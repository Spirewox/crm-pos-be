import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { randomUUID } from 'crypto';
import { allocateFifoCapped, type FifoAllocation } from './fifo';
import { lineSaleUnit, PosService, type ProductDoc } from './pos.service';
import { CheckoutService } from './checkout.service';
import { isDeviceToken, type PosOutboxActor } from './pos-auth';
import {
  OFFLINE_FLAG_LABEL, approvalCheck, cashierCheck, customerCheck, offlineTotals, offlinePayments, priceCheck, shortfallCheck, totalCheck,
  type OfflineCheck, type OfflinePayments,
} from './offline-sale';
import { saleMethod, salePaymentType } from './payment-parts';
import { lineKobo, roundKobo, toKobo } from './money';
import { quantityFromUnits, quantityUnits, savedQty } from './saved-qty';

/** The till's tax settings (pos.service mapLocation): VAT 7.5%, included in prices. */
const TAX_RATE_PCT = 7.5;
const TAX_INCLUSIVE = true;
export const OFFLINE_SALES_OFF = 'Offline selling is turned off for this location';

type Line = { productId: string; qty: number; unitPriceKobo: number; discountKobo: number; saleUnit: string; saleWeightKg?: number; name?: string };
type CustomerIn = { clientId: string; name: string; phone?: string };
const isCarton = (unit?: string) => String(unit || '').trim().toLowerCase().startsWith('carton');
const koboInt = (value: unknown, label: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new BadRequestException(`${label} must be a non-negative integer in kobo`);
  return n;
};
const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);
const oid = (id: unknown) => (typeof id === 'string' && Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null);
const refId = (value: unknown) => (value && typeof value === 'object' && '_id' in (value as any) ? String((value as any)._id) : value ? String(value) : '');

/**
 * POST /pos/offline-sales and POST /pos/offline-customers (offline mode phase 3,
 * specs/pos-offline-phase-3-offline-cash-sales.md).
 *
 * A cash sale a till made with the network down is always accepted: the cash was taken. Stock comes
 * from batches oldest first, each capped at its saved balance; anything beyond that is a shortfall.
 * Shortfalls, price differences, cashier and approval problems and a customer that couldn't be saved
 * become checks on one review of the sale in the CRM's sale-flag review. Sending a sale again returns
 * the sale already recorded; an open online checkout with the same clientSaleId is completed instead.
 */
@Injectable()
export class OfflineSalesService {
  constructor(@InjectConnection() private readonly db: Connection, private readonly pos: PosService, private readonly checkouts: CheckoutService) {}

  private model(name: string): Model<any> { return this.db.model(name) as unknown as Model<any>; }
  private session() { return (this.db.base as any).transactionAsyncLocalStorage?.getStore()?.session; }

  /** The till must be bound to the token's outlet, and that outlet must allow offline sales. */
  private async assertTill(user: PosOutboxActor, payload: Record<string, any>) {
    const hubId = String(payload.hubId || payload.storeId || user.hubId);
    if (hubId !== user.hubId) throw new ForbiddenException('Session is scoped to another location');
    if (!user.deviceId || (payload.deviceId && payload.deviceId !== user.deviceId)) throw new ForbiddenException('Session is scoped to another till');
    const device = await this.model('PosDevice').findOne({ device_id: user.deviceId, revoked: { $ne: true } }).lean();
    if (!device) throw new ForbiddenException('This till is not registered');
    if (String(device.hub) !== hubId) throw new ForbiddenException('This till is bound to another location');
    const hub = await this.model('Hub').findById(hubId).lean();
    if (!hub || hub.is_active === false) throw new ForbiddenException('Location not found');
    if (hub.pos_offline_sales === false) throw new ForbiddenException(OFFLINE_SALES_OFF);
    return { hub, device, hubId };
  }

  /**
   * A customer the till created offline: the one this till already sent (pos_client_id), else the
   * customer at this outlet with that phone, else a new one. A phone that belongs to another
   * outlet's customer is refused, as when the till adds a customer online.
   */
  private async resolveCustomer(hubId: string, input: CustomerIn, addedBy: Types.ObjectId): Promise<{ customer?: any; problem?: string }> {
    const Customer = this.model('Customer');
    const known = await Customer.findOne({ pos_client_id: input.clientId }).lean();
    if (known) {
      if (String(known.customer_location) !== hubId) return { problem: 'This customer was saved at another location.' };
      return { customer: known };
    }
    if (input.phone) {
      if (!/^\+?\d{7,15}$/.test(input.phone)) return { problem: 'The phone number is not valid.' };
      const existing = await Customer.findOne({ customer_phone: input.phone }).lean();
      if (existing) {
        if (String(existing.customer_location) !== hubId) return { problem: 'This phone already belongs to a customer at another location.' };
        return { customer: existing };
      }
    }
    try {
      const [created] = await Customer.create([{
        customer_type: 'b2c', customer_name: input.name, ...(input.phone ? { customer_phone: input.phone } : {}),
        customer_location: new Types.ObjectId(hubId), assigned_agent: addedBy, added_by: addedBy, joined_date: new Date(),
        pos_client_id: input.clientId,
      }], { session: this.session() });
      return { customer: created.toObject() };
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      const again = await Customer.findOne({ pos_client_id: input.clientId }).lean();
      if (again) return { customer: again };
      throw error;
    }
  }

  private customerInput(raw: any): CustomerIn | null {
    if (!raw || typeof raw !== 'object') return null;
    const clientId = text(raw.clientId ?? raw.id, 150), name = text(raw.name, 200), phone = text(raw.phone, 20);
    if (!clientId || !name) return null;
    return { clientId, name, ...(phone ? { phone } : {}) };
  }

  /** The person who made a record, who must exist; returns their account and whether they belong to the outlet. */
  private async staff(id: unknown, hub: any) {
    const person = oid(id) ? await this.model('User').findById(id).populate('role').lean() : null;
    if (!person) return null;
    const atOutlet = refId(person.hub) === String(hub._id) || refId(hub.hub_manager) === String(person._id);
    return { person, atOutlet, active: person.is_active !== false, roleName: person.role?.name as string | undefined };
  }

  /**
   * GET /pos/customers/cache: every customer at the till's outlet (id, name, phone), which the till
   * keeps so it can pick customers offline. A PIN session or the till's device token.
   */
  async customerList(user: PosOutboxActor) {
    if (!user.deviceId) throw new ForbiddenException('Session is scoped to another till');
    const device = await this.model('PosDevice').findOne({ device_id: user.deviceId, revoked: { $ne: true } }).lean();
    if (!device || String(device.hub) !== user.hubId) throw new ForbiddenException('This till is bound to another location');
    const rows = await this.model('Customer').find({ customer_location: new Types.ObjectId(user.hubId) })
      .select('customer_name customer_phone').sort({ customer_name: 1 }).limit(20_000).lean();
    return { data: rows.filter((row) => String(row.customer_name || '').trim()).map((row) => ({ id: String(row._id), name: row.customer_name, phone: row.customer_phone || undefined })) };
  }

  /** POST /pos/offline-customers: a customer the till added offline, sent ahead of its sale. */
  async createCustomer(user: PosOutboxActor, payload: Record<string, any>) {
    const { hub, hubId } = await this.assertTill(user, payload);
    const input = this.customerInput(payload);
    if (!input) throw new BadRequestException('Customer name and the till\'s customer id are required');
    const by = isDeviceToken(user) ? payload.createdById : (payload.createdById || user.sub);
    const staff = await this.staff(by, hub);
    if (!staff) throw new BadRequestException('Each record must name the staff member who made it');
    const result = await this.pos.inventoryTransaction(() => this.resolveCustomer(hubId, input, staff.person._id));
    // A refusal: the till marks the customer as needing attention; the sale goes as walk-in.
    if (!result.customer) throw new BadRequestException(result.problem);
    const row = result.customer;
    return { data: { id: String(row._id), clientId: input.clientId, name: row.customer_name, phone: row.customer_phone } };
  }

  private lines(payload: Record<string, any>): Line[] {
    const raw = Array.isArray(payload.lines) ? payload.lines : Array.isArray(payload.items) ? payload.items : [];
    if (!raw.length) throw new BadRequestException('Sale has no items');
    return raw.map((line: any) => {
      const productId = String(line.productId || line.product || '');
      if (!Types.ObjectId.isValid(productId)) throw new BadRequestException('Each line needs a product');
      const qty = Number(line.qty ?? line.quantity);
      if (!(qty > 0) || !Number.isFinite(qty)) throw new BadRequestException('Each line needs a quantity');
      const saleWeightKg = Number(line.saleWeightKg);
      return {
        productId, qty, name: text(line.name, 200) || undefined,
        unitPriceKobo: koboInt(line.unitPrice, 'Unit price'), discountKobo: koboInt(line.discount ?? 0, 'Discount'),
        saleUnit: text(line.saleUnit || line.unit, 40),
        ...(saleWeightKg > 0 ? { saleWeightKg } : {}),
      };
    });
  }

  /** How much of the product's stock unit a line uses (the same rules as pos.service priceCart). */
  private stockQuantity(product: ProductDoc, line: Line) {
    if (!isCarton(product.unit_of_measure)) return line.qty;
    const weight = Number(product.carton_weight) || 0;
    if (line.saleUnit === 'Kg') {
      if (!(weight > 0)) throw new BadRequestException(`Set the SKU carton weight before selling ${product.name} by Kg`);
      return line.qty / weight;
    }
    if (line.saleUnit !== 'Carton') throw new BadRequestException(`Select Carton or Kg for ${product.name}`);
    if (!(weight > 0)) throw new BadRequestException(`Set the SKU carton weight before selling ${product.name} by Carton`);
    if (!(Number(line.saleWeightKg) > 0)) throw new BadRequestException(`Weighed kg is required for Carton sales of ${product.name}`);
    return Number(line.saleWeightKg) / weight;
  }

  private async existingView(sale: any) {
    return { data: { ...(await this.saleView(sale)), recordedAt: sale.recorded_at || sale.date, syncedAt: sale.synced_at || sale.createdAt }, idempotent: true };
  }

  /** What the till keeps: the sale, its checks and (offline mode phase 4) the checkout its transfer/card payments are reviewed on. */
  private async saleView(sale: any) {
    const checkout = await this.model('PosCheckout').findOne({ client_sale_id: sale.client_sale_id }).select('_id status payment_review.submissions.id payment_review.submissions.client_submission_id').lean();
    return { id: String(sale._id), clientSaleId: sale.client_sale_id, flags: sale.offline_flags || [],
      checkoutId: checkout ? String(checkout._id) : null, checkoutStatus: checkout?.status ?? null,
      reviewSubmissions: (checkout?.payment_review?.submissions || []).filter((s: any) => s.client_submission_id)
        .map((s: any) => ({ clientSubmissionId: s.client_submission_id, submissionId: s.id })) };
  }

  /** POST /pos/offline-sales. */
  async record(user: PosOutboxActor, payload: Record<string, any>) {
    const clientSaleId = text(payload.clientSaleId || payload.id, 150);
    if (!clientSaleId) throw new BadRequestException('clientSaleId is required');
    const { hub, device, hubId } = await this.assertTill(user, payload);
    const existing = await this.model('Sale').findOne({ client_sale_id: clientSaleId }).lean();
    if (existing) {
      if (String(existing.hub) !== hubId || (existing.device_id && existing.device_id !== user.deviceId)) throw new ForbiddenException('Transaction belongs to another location or till');
      return await this.existingView(existing);
    }
    const lines = this.lines(payload);
    const recordedAt = new Date(String(payload.createdAt || ''));
    if (!Number.isFinite(+recordedAt)) throw new BadRequestException('createdAt is required');
    const cashierId = isDeviceToken(user) ? payload.cashierId : (payload.cashierId || user.sub);
    const cashier = await this.staff(cashierId, hub);
    if (!cashier) throw new BadRequestException('Each record must name the staff member who made it');
    const orderDiscountKobo = koboInt(payload.orderDiscount ?? 0, 'Cart discount');
    const claimedTotal = koboInt(payload.total, 'Total');
    // Cash, plus (offline mode phase 4) transfer/card payments that go to payment review.
    const payments = offlinePayments(payload.payments, claimedTotal);
    if ('error' in payments) throw new BadRequestException(payments.error);
    const offline = { cashier: cashier.person, recordedAt, totalKobo: claimedTotal, payments, shiftId: text(payload.shiftId, 150) || undefined };

    try {
      return await this.pos.inventoryTransaction(async () => {
        await this.pos.lockPaymentProducts({ lines });
        // An online checkout with this clientSaleId may have money confirmed already: then the sale is paid
        // by those parts plus offline payments for the rest only (completeOffline, offlineRest).
        const make = (paid: OfflinePayments) => this.createSale({ payload, lines, hub, device, hubId, clientSaleId, recordedAt, cashier, orderDiscountKobo, claimedTotal, payments: paid });
        const completed = await this.checkouts.completeOffline(clientSaleId, hubId, String(user.deviceId), make, offline);
        let sale: any;
        if (completed) sale = await this.model('Sale').findById(completed.saleId).lean();
        else {
          const made = await make(payments);
          sale = made.sale;
          if (payments.reviews.length) await this.checkouts.openOfflineReview({ ...offline, cashKobo: payments.cashKobo, reviews: payments.reviews, sale, snapshot: made.snapshot });
        }
        return { data: { ...(await this.saleView(sale)), recordedAt: sale.recorded_at, syncedAt: sale.synced_at, completedCheckout: Boolean(completed && !payments.reviews.length) }, idempotent: false };
      });
    } catch (error: any) {
      // Two sends of the same sale at once: the second finds the first.
      if (error?.code !== 11000) throw error;
      const again = await this.model('Sale').findOne({ client_sale_id: clientSaleId }).lean();
      if (!again) throw error;
      return await this.existingView(again);
    }
  }

  private async createSale(input: {
    payload: Record<string, any>; lines: Line[]; hub: any; device: any; hubId: string; clientSaleId: string; recordedAt: Date;
    cashier: NonNullable<Awaited<ReturnType<OfflineSalesService['staff']>>>; orderDiscountKobo: number; claimedTotal: number; payments: OfflinePayments;
  }): Promise<{ sale: any; snapshot: any }> {
    const { payload, lines, hub, device, hubId, clientSaleId, recordedAt, cashier } = input;
    const checks: OfflineCheck[] = [];

    // Customer: a known customer, one added offline, or walk-in.
    let customer: any = null;
    let note = text(payload.note, 500);
    const pick = oid(payload.customerId) ? await this.model('Customer').findById(payload.customerId).lean() : null;
    const added = this.customerInput(payload.newCustomer);
    if (pick) customer = pick;
    else if (added) {
      const resolved = await this.resolveCustomer(hubId, added, cashier.person._id);
      if (resolved.customer) customer = resolved.customer;
      else {
        checks.push(customerCheck({ name: added.name, phone: added.phone, problem: resolved.problem || 'The customer could not be saved.' }));
        note = [note, `Customer: ${added.name}${added.phone ? ` (${added.phone})` : ''}`].filter(Boolean).join(' · ');
      }
    } else if (payload.customerId && payload.customerName) {
      checks.push(customerCheck({ name: text(payload.customerName, 200), problem: 'The customer is not known to the server.' }));
      note = [note, `Customer: ${text(payload.customerName, 200)}`].filter(Boolean).join(' · ');
    }

    // Stock and prices, line by line.
    const items: any[] = [];
    const priceLines: Parameters<typeof priceCheck>[0] = [];
    const snapshotLines: any[] = [];
    const lineDiscounts: Array<{ name: string; grossKobo: number; discountKobo: number }> = [];
    const shortByProduct = new Map<string, { product: ProductDoc; quantity: number }>();
    const takenByBatch = new Map<string, Record<string, number>>();
    const deductions: Array<{ product: ProductDoc; allocation: FifoAllocation; unitPriceNaira: number }> = [];
    const stockByProduct = new Map<string, { product: ProductDoc; quantity: number }>();
    let profit = 0;
    for (const sent of lines) {
      const product = await this.model('Product').findById(sent.productId).lean() as ProductDoc | null;
      if (!product || String(product.hub) !== hubId) throw new ForbiddenException('A product on this sale is not stocked at this location');
      const line = { ...sent, saleUnit: lineSaleUnit(product.unit_of_measure, sent.saleUnit) };
      // An offline sale is never refused, so an amount too small to store counts as the smallest one.
      const stockQuantity = quantityFromUnits(Math.max(1, quantityUnits(this.stockQuantity(product, line), product.unit_of_measure)), product.unit_of_measure);
      const name = product.name;
      snapshotLines.push({ product: { _id: product._id, sku: (product as any).sku }, name, saleUnit: line.saleUnit, quantity: line.qty,
        unitPriceKobo: line.unitPriceKobo, discountKobo: line.discountKobo, ...(line.saleWeightKg ? { saleWeightKg: line.saleWeightKg } : {}) });
      const serverPrice = toKobo(line.saleUnit === 'Carton' ? product.carton_price : product.base_selling_price);
      priceLines.push({ name, saleUnit: line.saleUnit || product.unit_of_measure || 'unit', tillUnitPriceKobo: line.unitPriceKobo, serverUnitPriceKobo: serverPrice });
      lineDiscounts.push({ name, grossKobo: lineKobo(line.unitPriceKobo, line.qty), discountKobo: line.discountKobo });
      const used = takenByBatch.get(line.productId) || {};
      const batches = (await this.pos.openBatches(product)).map((batch) => ({
        id: batch.batchNumber, batchNumber: batch.batchNumber, date: batch.date, createdAt: batch.createdAt,
        quantityRemaining: Math.max(0, batch.quantityRemaining - (used[batch.batchNumber] || 0)), unitCost: batch.unitCost,
      }));
      const { allocations, shortfall } = allocateFifoCapped(batches, stockQuantity, product.unit_of_measure);
      for (const allocation of allocations) used[allocation.batch_number] = (used[allocation.batch_number] || 0) + allocation.quantity;
      takenByBatch.set(line.productId, used);
      const total = stockByProduct.get(line.productId) || { product, quantity: 0 };
      total.quantity += stockQuantity; stockByProduct.set(line.productId, total);
      const parts: Array<{ quantity: number; batchNumber?: string; unitCostKobo: number }> = allocations.map((a) => ({ quantity: a.quantity, batchNumber: a.batch_number, unitCostKobo: a.unit_cost }));
      if (shortfall > 0) {
        parts.push({ quantity: shortfall, unitCostKobo: toKobo(product.avg_unit_cost) });
        const short = shortByProduct.get(line.productId) || { product, quantity: 0 };
        short.quantity += shortfall; shortByProduct.set(line.productId, short);
      }
      // The sale's line is split by batch, its quantity, kg and discount in proportion (as online).
      let assigned = 0;
      parts.forEach((part, index) => {
        const share = part.quantity / stockQuantity;
        const discount = index === parts.length - 1 ? line.discountKobo - assigned : roundKobo(line.discountKobo * share);
        assigned += discount;
        const quantity = line.qty * share;
        items.push({
          product: product._id, product_name: name, quantity, unit: line.saleUnit, sale_unit: line.saleUnit, stock_quantity: part.quantity,
          sale_weight_kg: line.saleWeightKg != null && line.saleUnit === 'Carton' ? line.saleWeightKg * share : undefined,
          category: product.category, batch_number: part.batchNumber, unit_cost: part.unitCostKobo / 100, unit_price: line.unitPriceKobo / 100,
        });
        profit += (line.unitPriceKobo * quantity - discount) / 100 - (part.unitCostKobo / 100) * part.quantity;
      });
      const perStockKobo = line.saleUnit === 'Carton' && stockQuantity > 0 ? roundKobo((line.unitPriceKobo * line.qty) / stockQuantity) : line.unitPriceKobo;
      for (const allocation of allocations) deductions.push({ product, allocation, unitPriceNaira: perStockKobo / 100 });
    }

    const computed = offlineTotals(lines.map((l) => ({ unitPriceKobo: l.unitPriceKobo, qty: l.qty, discountKobo: l.discountKobo })), input.orderDiscountKobo, TAX_RATE_PCT, TAX_INCLUSIVE);
    for (const check of [
      shortfallCheck([...shortByProduct.values()].map((s) => ({ name: s.product.name, quantity: s.quantity, unit: s.product.unit_of_measure || 'units' }))),
      priceCheck(priceLines),
      totalCheck({ claimedTotalKobo: input.claimedTotal, computedTotalKobo: computed.total }),
    ]) if (check) checks.push(check);

    // Who sold it, and who approved its discount.
    const signIns = device.staff_sign_ins;
    const lastRaw = signIns instanceof Map ? signIns.get(String(cashier.person._id)) : signIns?.[String(cashier.person._id)];
    const signInMode = payload.signIn?.mode === 'offline' ? 'offline' : payload.signIn?.mode === 'online' ? 'online' : undefined;
    const cashierProblem = cashierCheck({ name: cashier.person.full_name, active: cashier.active, atOutlet: cashier.atOutlet,
      signInMode, lastOnlineSignIn: lastRaw ? new Date(lastRaw) : null, recordedAt });
    const approvalIn = payload.offlineApproval && typeof payload.offlineApproval === 'object' ? payload.offlineApproval : null;
    const approver = approvalIn ? await this.staff(approvalIn.approverId, hub) : null;
    const approvalProblem = approvalCheck({
      lineDiscounts, orderDiscountKobo: input.orderDiscountKobo, afterLinesKobo: computed.afterLines,
      approval: approvalIn ? { approverId: String(approvalIn.approverId || ''), discountKobo: Number.isSafeInteger(approvalIn.discountKobo) ? approvalIn.discountKobo : undefined } : null,
      approver: approver ? { name: approver.person.full_name, active: approver.active, atOutlet: approver.atOutlet, canApprove: approver.roleName === 'hub_manager' } : null,
    });
    for (const check of [cashierProblem, approvalProblem]) if (check) checks.push(check);
    // Most serious first: it is the review's reason.
    const order = ['offline_stock_shortfall', 'offline_price_difference', 'offline_cashier', 'offline_approval', 'offline_customer'];
    checks.sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason));

    const amount = input.claimedTotal / 100;
    // Every payment goes on the sale. Transfer/card ones stay under review (and the sale Pending) until a reviewer approves.
    const { cashKobo, reviews } = input.payments;
    const salePayments = [
      ...(cashKobo > 0 ? [{ method: 'Cash', amount: cashKobo / 100, channel: 'manual', confirmed_by: cashier.person._id, confirmed_by_name: cashier.person.full_name, at: recordedAt }] : []),
      ...reviews.map((r) => ({ method: saleMethod(r.method), amount: r.amountKobo / 100, reference: r.reference, channel: 'review', status: 'under_review' })),
    ];
    const underReview = reviews.length > 0;
    const profitAmount = Math.round(profit * 100) / 100;
    const now = new Date();
    const [sale] = await this.model('Sale').create([{
      customer: customer?._id ?? null, customer_name: customer?.customer_name || 'Walk-in',
      amount, profit_amount: profitAmount, profit_margin: amount ? Math.round((profitAmount / amount) * 10000) / 100 : 0,
      date: recordedAt, agent: cashier.person._id, agent_name: cashier.person.full_name || text(payload.cashierName, 200) || 'Cashier',
      hub: new Types.ObjectId(hubId), status: underReview ? 'Pending' : 'Paid', item: items[0] || null, items, notes: note || undefined,
      channel: 'POS', delivery_status: 'N/A', payment_type: salePaymentType(salePayments) ?? 'Cash', payments: salePayments,
      payment_mode: 'Full Payment', amount_paid: underReview ? cashKobo / 100 : amount, ...(underReview ? { payment_under_review: true } : {}),
      device_id: device.device_id, source: 'pos', client_sale_id: clientSaleId,
      offline: true, recorded_at: recordedAt, synced_at: now,
      offline_shortfall: shortByProduct.size ? [...shortByProduct.values()].map((s) => ({ product: s.product._id, product_name: s.product.name, quantity: Math.round(s.quantity * 1e6) / 1e6 })) : undefined,
      offline_flags: checks.length ? [...new Set(checks.map((c) => c.reason))] : undefined,
    }], { session: this.session() });

    // Batches move by what they gave; the product by everything sold (it may go below zero).
    for (const { product, allocation, unitPriceNaira } of deductions) {
      await this.pos.writeStockLog({ product, type: 'SALE', quantity: -allocation.quantity, unitCost: allocation.unit_cost / 100, unitPrice: unitPriceNaira,
        referenceId: clientSaleId, agentId: String(cashier.person._id), batchNumber: allocation.batch_number, notes: 'POS sale (offline)' });
      await this.pos.syncSavedBatchBalances(product._id, allocation.batch_number, -allocation.quantity);
    }
    for (const { product, quantity } of stockByProduct.values()) {
      const fresh = await this.model('Product').findById(product._id).lean();
      const reserved = Number(fresh?.reserved_stock || 0), current = Number(fresh?.current_stock || 0);
      // Stock held for another till's open checkout can't be taken (the inventory guard refuses it);
      // the sale still records the full quantity and the shortfall check covers the rest.
      const take = reserved > 0 ? Math.min(quantity, Math.max(0, current - reserved)) : quantity;
      await this.model('Product').updateOne({ _id: product._id }, { $set: { current_stock: savedQty(current - take, product.unit_of_measure), last_stock_update: now } });
    }

    if (checks.length) await this.openReview(sale, checks, hubId);
    return { sale: sale.toObject(), snapshot: { lines: snapshotLines, subtotal: computed.subtotal, discount: computed.discount,
      tax: computed.tax, taxRatePct: TAX_RATE_PCT, taxInclusive: TAX_INCLUSIVE, total: input.claimedTotal } };
  }

  /** One review of the sale in the CRM's sale-flag review, with every check on it. */
  private async openReview(sale: any, checks: OfflineCheck[], hubId: string) {
    const session = this.session();
    const now = new Date();
    const reviewId = new Types.ObjectId();
    const reason = checks[0].reason;
    await this.db.collection('credit_reviews').insertOne({
      _id: reviewId, kind: 'sale', credit: null, sale: sale._id, customer: sale.customer ?? null, customer_name: sale.customer_name,
      hub: new Types.ObjectId(hubId), amount_owed: 0, sale_amount: sale.amount, reason,
      note: checks.map((c) => c.summary).join(' '), advised: { kind: 'other' }, status: 'open',
      raised_by: null, raised_by_name: 'Till (offline sale)', system: true, offline_checks: checks,
      createdAt: now, updatedAt: now, __v: 0,
    }, { session });
    await this.model('Sale').updateOne({ _id: sale._id }, { $set: { review_id: reviewId } }, { session });
    await this.db.collection('crm_event_outbox').insertOne({
      eventId: randomUUID(), type: 'credit.review.opened.v1', status: 'pending', generation: 0, attempts: 0,
      occurredAt: now, nextDispatchAt: now, dedupeKey: `pos-offline-sale-review:${sale._id}`,
      payload: { review_id: String(reviewId), kind: 'sale', sale_id: String(sale._id), hub: hubId, raised_by: null,
        customer_name: sale.customer_name, amount: sale.amount, reason: [...new Set(checks.map((c) => OFFLINE_FLAG_LABEL[c.reason]))].join(', '),
        advised: 'Check the offline sale' },
    }, { session });
  }
}
