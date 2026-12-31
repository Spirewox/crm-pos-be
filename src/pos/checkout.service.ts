import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { randomUUID } from 'crypto';
import { PosService } from './pos.service';
import { isDeviceToken, PosJwtPayload, type PosOutboxActor } from './pos-auth';
import { bullmqReconciliationEnabled, checkoutConfiguration, queuedPaymentDispatchEnabled, settingMilliseconds } from './checkout-config';
import { MoniepointClient, TerminalEvidence } from './moniepoint.client';
import { ProviderFailure } from './payment-provider';
import type { PspAuditService } from './psp-audit.service';
import type { WebhookTrace } from './psp-audit';
import { eventLog } from '../events/event-jobs';
import { isEventId } from '../events/event-outbox';
import { paymentReconciliationQueue } from '../events/payment-reconciliation';
import { saveLiveNotice } from '../events/live-notices';
import { checkReceiptPhoto, receiptPhotoKey, storeReceiptPhoto, type UploadedPhoto } from './payment-review-photo';
import { safeMessage } from './payment-trace';
import { allParts, fitPart, fitPartWithExtra, partTotals, partsView, receiptPayments, saleMethod, salePaymentType, storedParts, type PartMethod, type PartTotals, type PaymentPart } from './payment-parts';
import { naira, type OfflinePayments, type OfflineReviewPayment } from './offline-sale';
import { lineKobo, toKobo } from './money';

/** Offline mode phase 4: an offline sale's payments and who made it, for its payment-review checkout. */
export type OfflineReviewInput = { cashier: { _id: unknown; full_name?: string }; recordedAt: Date; totalKobo: number; cashKobo: number;
  reviews: OfflineReviewPayment[]; shiftId?: string };
/** An offline sale as POST /pos/offline-sales parsed it: who made it, its total and what the till took. */
export type OfflineSaleInput = Omit<OfflineReviewInput, 'cashKobo' | 'reviews'> & { payments: OfflinePayments };

/**
 * Offline mode phase 4: the till lost the network after part of this checkout was confirmed online, then
 * sold it offline. The offline payments may only cover what is still to pay: cash is cut to the rest; transfer
 * or card payments that come to more are refused, so money is never recorded twice.
 */
export function offlineRest(totalKobo: number, priorKobo: number, payments: OfflinePayments): OfflinePayments | { error: string } {
  if (!(priorKobo > 0)) return payments;
  const still = totalKobo - priorKobo;
  const reviewKobo = payments.reviews.reduce((sum, r) => sum + r.amountKobo, 0);
  if (still < reviewKobo) return { error: `${naira(priorKobo)} of this sale was paid before the till went offline. The transfer or card payments taken offline come to ${naira(reviewKobo)}, more than the ${naira(Math.max(0, still))} still to pay, so the sale was not recorded. A manager can finish or cancel it in Unfinished checkouts.` };
  return { cashKobo: still - reviewKobo, reviews: payments.reviews };
}

/** Reviewer-cancelled split sales whose money was already taken; the CRM gives it back (refunds are CRM-only). */
export const CASH_TO_GIVE_BACK = 'pos_cash_to_give_back';

/** Start of the Lagos business day (no daylight saving there). */
const lagosDayStart = (at: number) => new Date(new Date(at + 3_600_000).toISOString().slice(0, 10) + 'T00:00:00+01:00');
/** Part-paid sales made from this day become partial credit at the end of the day (agreed 2026-12-29). */
const DAY_END_CREDIT_FROM = '2026-12-29';
/** The last time money was sent, decided or asked for on a checkout: a balance is left until the end of that day. */
function lastPaymentActivity(row: any, attempts: any[]): number {
  const times = [row.createdAt, ...storedParts(row).map(p => p.confirmed_at), ...attempts.map(a => a.createdAt),
    ...(row.payment_review?.submissions || []).flatMap((s: any) => [s.submitted_at, s.decided_at])];
  return Math.max(...times.filter(Boolean).map((t: any) => +new Date(t)));
}

const TRANSFER_GRACE_MS = 5 * 60_000;
const ACTIVE = ['queued', 'pending', 'unknown', 'review'];
const SQUAD_REMOVED = 'Squad is no longer supported. If the customer paid, confirm the money manually.';
const COMPLETED_PAGE = 100;
const paymentLease = () => new Date(Date.now() + Math.max(90_000, settingMilliseconds('MONIEPOINT_HTTP_TIMEOUT_MS', 10_000) + 30_000));
const activeLease = (owner: string) => ({ lease_owner: owner, lease_until: { $gt: new Date() } });
const money = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadRequestException('Amount must be a non-negative integer in kobo');
  return value;
};
const kobo = (value: unknown) => toKobo(value);
const creditStatus = (balance: number, due: Date) => balance === 0 ? 'Clear' : new Date(due).getTime() < Date.now() ? 'Overdue' : 'Pending';

// Payment review (docs/payment-review.md): card, transfer and other payments are checked in the CRM.
const REVIEW_METHODS = ['Transfer', 'Card', 'Other'];
const OPEN_REVIEW_STATES = ['waiting', 'deciding', 'rejected'];
const SEND_FOR_REVIEW = 'Send card, transfer and other payments for review';
const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);
/**
 * Split payments: money can still be taken while the checkout is open. A checkout goes to `payment_review`
 * once nothing is left to collect and a part is with the reviewers; a rejected part reopens it there.
 */
const COLLECTING = ['awaiting', 'review', 'payment_review'];
const collecting = (row: any) => row.due_kobo > 0 && COLLECTING.includes(row.status) && row.payment_review?.state !== 'deciding';
/** Room for a new cash or review part, including live Moniepoint attempts it may take over. */
const roomFor = (totals: PartTotals) => totals.remainingKobo + totals.replaceableKobo;
const partId = () => randomUUID();
const DECIDED = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' } as const;
/** An unfinished checkout with money taken shows as a warning after this long. */
export const UNFINISHED_WARN_MS = 30 * 60_000;
/** Moniepoint requests that may still be paid on the terminal: a manager waits for them before cancelling. */
const LIVE_ON_TERMINAL = ['pending', 'unknown', 'review'];
const LIVE_MONIEPOINT = 'A Moniepoint payment is still in progress on the terminal. Wait for it to finish (up to 5 minutes) or check the terminal, then try again.';
/** The CRM's audit trail (fud-farmer-crm-be src/audit-trail): the till writes its manager cancels there too. */
const CRM_AUDIT_LOGS = 'auditlogs';
const reviewView = (review: any) => review ? {
  state: review.state, error: review.error || null,
  submissions: (review.submissions || []).map((s: any) => ({ id: s.id, method: s.method, amountKobo: s.amount_kobo,
    reference: s.reference || null, note: s.note || null, hasPhoto: Boolean(s.photo_key), submittedAt: s.submitted_at,
    submittedByName: s.submitted_by_name || null, overpaidKobo: s.overpaid_kobo ?? 0, decision: s.decision || null, decisionReason: s.decision_reason || null,
    decidedAt: s.decided_at || null, decidedByName: s.decided_by_name || null, partId: s.part_id || null })),
} : null;

/** An archived credit is still owed but closed to payments (the CRM archives and restores it). */
const ARCHIVED_CREDIT = 'This credit is archived. A credit reviewer has to restore it in Sales OS first';

@Injectable()
export class CheckoutService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private working = false;
  constructor(@InjectConnection() private readonly db: Connection, private readonly pos: PosService, @Inject('PSP_AUDIT') private readonly audit: PspAuditService) {}
  private auditHttp(attempt: any) {
    return this.audit.http({ provider_id: attempt.provider, account_key: attempt.account_key, attempt_id: String(attempt._id),
      checkout_id: String(attempt.checkout), merchant_reference: attempt.merchant_reference, terminal_serial: attempt.terminal_serial,
      location_id: String(attempt.audit_location || ''), device_id: attempt.audit_device, cashier_id: attempt.audit_cashier,
      business_id: attempt.account_snapshot?.businessId, business_owner_id: attempt.account_snapshot?.businessOwnerId, amount_kobo: attempt.amount_kobo,
      correlation_id: attempt.audit_correlation_id });
  }
  private async auditedAttempt(attempt: any, correlationId?: string) {
    const checkout = await this.model('PosCheckout').findById(attempt.checkout).lean();
    return { ...(attempt.toObject ? attempt.toObject() : attempt), audit_location: checkout?.hub,
      audit_device: checkout?.device_id, audit_cashier: checkout?.cashier ? String(checkout.cashier) : undefined, audit_correlation_id: correlationId };
  }
  private model(name: string): Model<any> { return this.db.model(name) as unknown as Model<any>; }
  private atomic<T>(work: () => Promise<T>): Promise<T> { return this.pos.inventoryTransaction(work); }

  onModuleInit() {
    if (process.env.POS_PAYMENT_WORKER_ENABLED === 'false') return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, 1000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async actor(user: Omit<PosJwtPayload, 'role'> & { role?: PosJwtPayload['role'] }, row?: any) {
    const staff = await this.model('User').findById(user.sub).populate('role').lean();
    const hub = await this.model('Hub').findById(user.hubId).lean();
    const device = await this.model('PosDevice').findOne({ device_id: user.deviceId, hub: user.hubId, revoked: { $ne: true } }).lean();
    const role = user.role ?? (staff?.role?.name === 'hub_manager' ? 'manager' : 'cashier');
    if (!staff || staff.is_active === false || !hub || hub.is_active === false || !device ||
      staff.role?.name !== (role === 'manager' ? 'hub_manager' : 'cashier') ||
      (String(staff.hub) !== user.hubId && !(role === 'manager' && String(hub.hub_manager) === user.sub))) throw new ForbiddenException('Your till or location assignment is not active');
    if (row && (String(row.hub) !== user.hubId || (role !== 'manager' && String(row.cashier) !== user.sub))) throw new ForbiddenException('This checkout is not assigned to you');
    return { staff, device };
  }

  private async customer(user: PosJwtPayload, id: unknown) {
    if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) throw new BadRequestException('Select a registered customer');
    const customer = await this.model('Customer').findOne({ _id: id, customer_location: user.hubId }).lean();
    if (!customer?.customer_name?.trim()) throw new BadRequestException('Select a named customer at this location');
    return customer;
  }

  async options(user: PosJwtPayload) {
    await this.actor(user);
    const config = checkoutConfiguration(), mapping = config.terminals[user.deviceId || ''];
    const moniepoint = process.env.MONIEPOINT_ENABLED === 'true' && !config.errors.length && mapping?.hubId === user.hubId;
    const moniepointReason = !mapping || mapping.hubId !== user.hubId ? 'No Moniepoint terminal configured for this till.' :
      config.errors.length ? 'Moniepoint configuration needs attention.' : process.env.MONIEPOINT_ENABLED !== 'true' ? 'Moniepoint is currently disabled.' : null;
    return { enabled: true, methods: [
      { id: 'moniepoint', name: 'Moniepoint', available: Boolean(moniepoint), reason: moniepointReason },
      { id: 'manual', name: 'Confirm payment received', available: true, reason: null },
    ] };
  }

  private async row(user: PosJwtPayload, id: string) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Checkout not found');
    const row = await this.model('PosCheckout').findById(id);
    if (!row) throw new NotFoundException('Checkout not found');
    await this.actor(user, row); return row;
  }

  private async lock(id: any) {
    const row = await this.model('PosCheckout').findOneAndUpdate({ _id: id }, { $inc: { __v: 1 } }, { returnDocument: 'after' });
    if (!row) throw new NotFoundException('Checkout not found');
    return row;
  }

  async create(user: PosJwtPayload, input: any, repayment = false) {
    const { staff } = await this.actor(user);
    const customer = await this.customer(user, input.customerId);
    const clientSaleId = String(input.clientSaleId || '').trim();
    if (!clientSaleId || clientSaleId.length > 150) throw new BadRequestException('A valid clientSaleId is required');
    const existing = await this.model('PosCheckout').findOne({ client_sale_id: clientSaleId });
    if (existing) { await this.actor(user, existing); return this.view(existing); }
    let row: any;
    try {
      row = await this.atomic(async () => {
        const marker = await this.db.collection('pos_payment_rollout').findOne({ _id: 'reservations-v1' as any });
        if (!repayment && (process.env.POS_PAYMENT_RESERVATIONS_ENABLED !== 'true' || marker?.ready !== true)) throw new ServiceUnavailableException('Inventory reservation rollout is not ready');
        let total: number, due: number, snapshot: any, allocations: any, credit: any;
        const mode = repayment ? 'full_payment' : input.paymentMode;
        if (!['full_payment', 'partial_credit', 'full_credit'].includes(mode)) throw new BadRequestException('Choose a payment mode');
        let dueDate: Date | undefined;
        if (mode !== 'full_payment') {
          if (typeof input.dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) throw new BadRequestException('Choose a repayment due date');
          dueDate = new Date(`${input.dueDate}T23:59:59+01:00`);
          if (!Number.isFinite(+dueDate) || +dueDate < Date.now()) throw new BadRequestException('Due date cannot be in the past');
        }
        if (repayment) {
          if (!Types.ObjectId.isValid(input.creditId)) throw new BadRequestException('Choose an outstanding credit');
          credit = await this.model('CreditRecord').findOne({ _id: input.creditId, customer: customer._id, status: { $in: ['Pending', 'Overdue'] } });
          due = money(input.amountKobo); total = due;
          if (credit?.archived_at) throw new BadRequestException(ARCHIVED_CREDIT);
          if (!credit || due <= 0 || due > kobo(credit.amount_owed)) throw new BadRequestException('Amount exceeds the outstanding credit');
        } else {
          const reservation = await this.pos.reservePayment(user, { ...input, hubId: user.hubId, deviceId: user.deviceId });
          snapshot = reservation.snapshot; allocations = reservation.allocations; total = money(snapshot.total);
          if (total <= 0) throw new BadRequestException('Checkout total must be positive');
          due = mode === 'full_credit' ? 0 : mode === 'partial_credit' ? money(input.upfrontKobo) : total;
          if (mode === 'partial_credit' && (due <= 0 || due >= total)) throw new BadRequestException('Upfront amount must be greater than zero and less than the sale total');
        }
        const [created] = await this.model('PosCheckout').create([{
          client_sale_id: clientSaleId, kind: repayment ? 'repayment' : 'sale', hub: user.hubId, device_id: user.deviceId,
          cashier: user.sub, cashier_name: staff.full_name, customer: customer._id, customer_name: customer.customer_name,
          credit: credit?._id, mode, total_kobo: total, due_kobo: due, credit_kobo: total - due, due_date: dueDate,
          status: 'awaiting', reservation_state: repayment ? 'none' : 'held', snapshot, allocations,
          sale_payload: { ...input, customerId: String(customer._id), customerName: customer.customer_name, cashierName: staff.full_name, deviceId: user.deviceId, hubId: user.hubId },
        }]);
        if (due === 0) await this.complete(created, undefined, 'credit');
        return created;
      });
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      row = await this.model('PosCheckout').findOne({ client_sale_id: clientSaleId });
      if (!row) throw error;
      await this.actor(user, row);
    }
    return this.view(row);
  }

  /** The checkout's parts (with its live Moniepoint attempts) and what's paid, held and still to pay. */
  private async parts(row: any): Promise<{ parts: PaymentPart[]; totals: PartTotals }> {
    const attempts = await this.model('PosPaymentAttempt').find({ checkout: row._id, status: { $in: ACTIVE } })
      .select('status amount_kobo merchant_reference method createdAt').lean();
    const parts = allParts(row, attempts as any[]);
    return { parts, totals: partTotals(row.due_kobo || 0, parts) };
  }

  /** Stores the parts of a checkout from before split payments, so they can be changed. */
  private ensureParts(row: any): PaymentPart[] {
    if (!Array.isArray(row.parts)) {
      row.parts = storedParts(row);
      for (const s of row.payment_review?.submissions || []) {
        const part = row.parts.find((p: PaymentPart) => p.review_submission_id === s.id);
        if (part) s.part_id = part.id;
      }
      if (row.payment_review) row.markModified('payment_review');
    }
    row.markModified('parts');
    return row.parts;
  }

  /** Takes over live Moniepoint attempts for money the customer paid another way. */
  private async supersede(row: any, attemptIds: string[]) {
    if (!attemptIds.length) return;
    row.superseded_attempts = [...new Set([...(row.superseded_attempts || []), ...attemptIds])];
    row.markModified('superseded_attempts');
    // A request not yet sent never reaches the terminal.
    const queued = await this.model('PosPaymentAttempt').find({ _id: { $in: attemptIds }, status: 'queued' }).select('_id terminal_lock');
    for (const attempt of queued) await this.closeUnsentAttempt(attempt, 'The customer paid this part another way.');
  }

  async view(row: any) {
    const attempts = await this.model('PosPaymentAttempt').find({ checkout: row._id }).sort({ createdAt: 1 }).lean();
    const parts = allParts(row, attempts as any[]);
    const totals = partTotals(row.due_kobo || 0, parts);
    const open = collecting(row) && roomFor(totals) > 0;
    return { id: String(row._id), clientSaleId: row.client_sale_id, kind: row.kind, customerId: row.customer ? String(row.customer) : null, customerName: row.customer_name,
      cashierId: String(row.cashier), cashierName: row.cashier_name,
      status: row.status, paymentMode: row.mode, totalKobo: row.total_kobo, dueKobo: row.due_kobo, creditKobo: row.credit_kobo,
      transferGraceUntil: row.transfer_grace_until ?? null, dueDate: row.due_date, receipt: row.receipt || null, reviewReason: row.review_reason || null, createdAt: row.createdAt,
      // Split payments: every part so far, and what is paid, held (Moniepoint waiting or under review) and still to pay.
      parts: partsView(parts), paidKobo: totals.paidKobo, heldKobo: totals.heldKobo, remainingKobo: totals.remainingKobo,
      // Cash only; card, transfer and other payments go to payment review.
      canConfirmReceived: open,
      canSubmitForReview: open,
      paymentReview: reviewView(row.payment_review),
      attempts: attempts.map(a => ({ id: String(a._id), clientAttemptId: a.client_attempt_id, reference: a.merchant_reference, providerReference: a.provider_reference, providerPaidAt: a.provider_paid_at, provider: a.provider,
        method: a.method, status: a.status, amountKobo: a.amount_kobo, payableKobo: a.payable_kobo ?? null,
        feeKobo: a.fee_kobo ?? null, instructions: a.instructions || null, reviewReason: a.review_reason || null, createdAt: a.createdAt })) };
  }

  async get(user: PosJwtPayload, id: string, refresh = false) {
    const row = await this.row(user, id);
    if (refresh && !bullmqReconciliationEnabled()) {
      const attempts = await this.model('PosPaymentAttempt').find({ checkout: row._id, status: { $in: ACTIVE } });
      for (const attempt of attempts) await this.poll(attempt);
    }
    return this.view(await this.model('PosCheckout').findById(id));
  }

  /** Checkouts waiting for, being decided in, or rejected by payment review (cashier: own; manager: hub). */
  async openReviews(user: PosJwtPayload) {
    await this.actor(user);
    // A part can be with the reviewers while the cashier is still collecting the rest.
    const rows = await this.model('PosCheckout').find({ hub: user.hubId, status: { $in: COLLECTING },
      'payment_review.state': { $in: OPEN_REVIEW_STATES }, ...(user.role === 'manager' ? {} : { cashier: user.sub }) })
      .sort({ 'payment_review.updated_at': -1 }).limit(100);
    return { data: await Promise.all(rows.map(row => this.view(row))) };
  }

  /**
   * Unfinished checkouts: open ones where money was already taken, or a part was rejected or paid on a
   * Moniepoint request that is no longer live. Cashier: own (for the shift-close warning); manager: the outlet.
   */
  async unfinished(user: PosJwtPayload) {
    await this.actor(user);
    const rows = await this.model('PosCheckout').find({ hub: user.hubId, status: { $in: COLLECTING },
      'parts.status': { $in: ['confirmed', 'rejected'] }, ...(user.role === 'manager' ? {} : { cashier: user.sub }) })
      .sort({ createdAt: 1 }).limit(100);
    const now = Date.now();
    return { data: await Promise.all(rows.map(async row => {
      const live = await this.model('PosPaymentAttempt').exists({ checkout: row._id, status: { $in: LIVE_ON_TERMINAL } });
      const taken = storedParts(row).some(p => p.status === 'confirmed');
      return { ...(await this.view(row)), unfinished: {
        stale: taken && now - new Date(row.createdAt).getTime() > UNFINISHED_WARN_MS,
        moniepointLive: Boolean(live),
        canCancel: user.role === 'manager' && !live && row.payment_review?.state !== 'deciding',
        cancelRequested: Boolean(row.abandon_request),
      } };
    })) };
  }

  /** A manager cancels an unfinished checkout at the till (reason required). */
  async abandon(user: PosJwtPayload, id: string, input: any) {
    if (user.role !== 'manager') throw new ForbiddenException('Only a manager can cancel a checkout after money was taken.');
    const row = await this.row(user, id);
    const { staff } = await this.actor(user, row);
    const reason = text(input?.reason, 500);
    if (!reason) throw new BadRequestException('Say why the sale is cancelled.');
    const done = await this.abandonRow(row._id, { by: staff._id, by_name: staff.full_name, reason, source: 'till' });
    if (done) await this.db.db!.collection(CRM_AUDIT_LOGS).insertOne({
      timestamp: new Date(), user: staff._id, user_name: staff.full_name, action: 'POS_CHECKOUT_CANCELLED', entity_type: 'Sale',
      entity_id: String(row._id), category: 'sales', hub: row.hub, createdAt: new Date(), updatedAt: new Date(),
      details: `Cancelled unfinished till sale ${row.client_sale_id} at the till. Reason: ${reason}`,
    });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  /**
   * Cancels an unfinished checkout the way a reviewer cancel does: parts under review are cancelled, money
   * already taken goes on cash to give back, held stock is released and no sale is recorded. Returns false
   * when it was already cancelled, so repeating it changes nothing.
   */
  private async abandonRow(id: Types.ObjectId, by: { by: unknown; by_name: string; reason: string; source: 'till' | 'crm' }) {
    return this.atomic(async () => {
      const row = await this.lock(id);
      if (row.status === 'cancelled') {
        if (row.abandon_request) { row.abandon_request = undefined; await row.save(); }
        return false;
      }
      if (!COLLECTING.includes(row.status)) throw new ConflictException('This sale is already complete. Refunds are done in the CRM.');
      if (row.payment_review?.state === 'deciding') throw new ConflictException('A reviewer is deciding part of this payment right now. Try again in a moment.');
      if (await this.model('PosPaymentAttempt').exists({ checkout: row._id, status: { $in: LIVE_ON_TERMINAL } })) throw new ConflictException(LIVE_MONIEPOINT);
      const now = new Date();
      const parts = this.ensureParts(row);
      for (const part of parts) if (part.status === 'under_review') Object.assign(part, { status: 'cancelled', note: 'Sale cancelled by a manager' });
      const review = row.payment_review;
      if (review) {
        for (const s of review.submissions || []) if (!s.decision) Object.assign(s, { decision: 'cancelled', decision_reason: by.reason, decided_by: by.by, decided_by_name: by.by_name, decided_at: now });
        review.state = 'cancelled'; review.updated_at = now; delete review.error;
        row.markModified('payment_review');
      }
      await this.giveBack(row, parts, by);
      await this.closeUnsentAttempts(row._id);
      if (row.reservation_state === 'held') { await this.pos.releasePayment(row.allocations); row.reservation_state = 'released'; }
      if (row.offline && row.sale_id) await this.pos.cancelOfflineSale(row.sale_id, by);
      row.transfer_grace_until = undefined;
      row.abandoned = { by: by.by, by_name: by.by_name, reason: by.reason, source: by.source, at: now };
      row.abandon_request = undefined; row.abandon_error = undefined;
      row.status = 'cancelled';
      await row.save();
      await saveLiveNotice(this.db, { sourceKey: `payment-review-cancelled:${row._id}`, audience: { kind: 'till', hubId: String(row.hub), tillId: row.device_id },
        kind: 'payment-review-cancelled', title: 'Sale cancelled', reference: row.client_sale_id, message: by.reason });
      return true;
    });
  }

  /** Applies cancels CRM reviewers asked for (abandon_request); the CRM wrote the audit entry. */
  private async applyAbandonRequests() {
    const due = await this.model('PosCheckout').find({ 'abandon_request.at': { $exists: true } }).select('_id abandon_request').limit(10).lean();
    for (const candidate of due as any[]) {
      const request = candidate.abandon_request;
      try {
        await this.abandonRow(candidate._id, { by: request.by, by_name: request.by_name, reason: request.reason, source: 'crm' });
      } catch (error: any) {
        if (error?.code === 112 || error?.errorLabels?.includes?.('TransientTransactionError')) continue;
        // Sent back to the CRM with the reason (a payment still on the terminal, a sale that just completed).
        await this.model('PosCheckout').updateOne({ _id: candidate._id, 'abandon_request.at': request.at },
          { $set: { abandon_error: safeMessage(error) || 'The sale could not be cancelled' }, $unset: { abandon_request: '' } });
      }
    }
  }

  async list(user: PosJwtPayload, before?: string) {
    await this.actor(user);
    const filter: any = { hub: user.hubId, ...(user.role === 'manager' ? {} : { cashier: user.sub }) };
    if (before && Types.ObjectId.isValid(before)) filter._id = { $lt: new Types.ObjectId(before) };
    const rows = await this.model('PosCheckout').find(filter).sort({ _id: -1 }).limit(50);
    return { data: await Promise.all(rows.map(row => this.view(row))), nextCursor: rows.length === 50 ? String(rows[49]._id) : null };
  }

  /**
   * Receipts completed at or after `since` (oldest first), for a till catching up on payments
   * that finished while it was closed or offline. Small and indexed; no payment-attempt detail.
   * The till passes back the last `confirmedAt` it saw, so the cursor is the server's own clock.
   */
  async completedSince(user: PosJwtPayload, since: string) {
    const from = new Date(since);
    if (Number.isNaN(from.getTime())) throw new BadRequestException('completedSince must be an ISO date');
    await this.actor(user);
    const filter: any = { hub: user.hubId, status: 'completed', confirmed_at: { $gte: from },
      ...(user.role === 'manager' ? {} : { cashier: user.sub }) };
    const rows = await this.model('PosCheckout').find(filter).sort({ confirmed_at: 1, _id: 1 }).limit(COMPLETED_PAGE)
      .select('client_sale_id kind status receipt confirmed_at').lean();
    return { data: rows.map((row: any) => ({ id: String(row._id), clientSaleId: row.client_sale_id, kind: row.kind, status: row.status,
      receipt: row.receipt || null, confirmedAt: row.confirmed_at })), hasMore: rows.length === COMPLETED_PAGE };
  }

  async attempt(user: PosJwtPayload, id: string, input: any) {
    const checkout = await this.row(user, id);
    const provider = input.provider, method = input.method;
    if (provider !== 'moniepoint' || !['card', 'transfer', 'any'].includes(method)) throw new BadRequestException('Choose a supported payment provider and method');
    const clientId = String(input.clientAttemptId || '').trim();
    if (!clientId || clientId.length > 150) throw new BadRequestException('clientAttemptId is required');
    const findPrevious = async () => {
      const previous = await this.model('PosPaymentAttempt').findOne({ checkout: checkout._id, client_attempt_id: clientId }).select('provider method').lean();
      if (previous && (previous.provider !== provider || previous.method !== method)) throw new ConflictException('This attempt ID belongs to another provider or method');
      return previous;
    };
    if (await findPrevious()) return this.view(await this.model('PosCheckout').findById(id));
    const options = await this.options(user);
    if (!options.methods.find(m => m.id === provider)?.available) throw new ServiceUnavailableException('This provider is not configured for this till');
    const config = checkoutConfiguration(), mapping = config.terminals[user.deviceId!];
    const queuedDispatch = queuedPaymentDispatchEnabled();
    if (input.amountKobo != null) money(input.amountKobo);
    const created = await this.atomic(async () => {
      const row = await this.lock(checkout._id);
      if (await findPrevious()) return false;
      if (!collecting(row)) throw new ConflictException('Checkout is already closed');
      const { parts, totals } = await this.parts(row);
      const live = parts.some(p => p.status === 'pending' && p.channel === 'moniepoint');
      const acknowledged = input.acknowledgeDuplicateRisk === true;
      if (live && !acknowledged) throw new ConflictException('An earlier payment may still arrive. Confirm the duplicate-payment warning before switching.');
      // Split payments: a Moniepoint part is for what's still to pay, or a smaller amount the cashier typed.
      // A confirmed switch takes over the earlier live request, as before.
      const amount = input.amountKobo != null ? input.amountKobo : totals.remainingKobo || (acknowledged ? roomFor(totals) : 0);
      const fit = fitPart(row.due_kobo, parts, amount, acknowledged);
      if (!fit.ok) throw new BadRequestException(fit.reason);
      await this.supersede(row, fit.replace);
      if (fit.replace.length) await row.save();
      const attemptId = new Types.ObjectId();
      await this.model('PosPaymentAttempt').create([{
        _id: attemptId, checkout: row._id, client_attempt_id: clientId, merchant_reference: `MP-${attemptId}`,
        provider, method, account_key: mapping.accountKey,
        account_snapshot: config.accounts[mapping.accountKey],
        terminal_serial: mapping.terminalSerial,
        dispatch_actor: user.sub, dispatch_role: user.role, dispatch_device: user.deviceId,
        amount_kobo: amount, payable_kobo: amount,
        fee_kobo: 0, status: 'queued',
        next_check: new Date(Date.now() + (bullmqReconciliationEnabled() && !queuedDispatch ? 15_000 : 0)),
      }]);
      return true;
    }).catch(async error => {
      if (error?.code === 11000 && await findPrevious()) return false;
      throw error;
    });
    const attempt = created ? await this.model('PosPaymentAttempt').findOne({ checkout: checkout._id, client_attempt_id: clientId }) : null;
    if (attempt && !queuedDispatch) await this.dispatch(attempt);
    else if (attempt) eventLog('info', 'payment_dispatch_queued', {
      queue: paymentReconciliationQueue, provider, attemptId: String(attempt._id),
      correlationId: String(attempt._id), checkoutId: id, hubId: user.hubId,
    });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  private async dispatch(attempt: any, correlationId?: string) {
    const owner = randomUUID();
    const claimed = await this.atomic(async () => {
      const row = await this.lock(attempt.checkout);
      if (['completed', 'cancelled'].includes(row.status)) {
        await this.closeUnsentAttempts(row._id);
        return null;
      }
      const filter = { _id: attempt._id, status: 'queued',
        ...(correlationId != null ? { next_check: attempt.next_check ?? null, lease_until: attempt.lease_until ?? null } : {}) };
      const queued = await this.model('PosPaymentAttempt').findOne(filter).lean();
      if (!queued) return null;
      const ineligible = await this.dispatchIneligibility(row, queued);
      if (ineligible) {
        await this.closeUnsentAttempt(queued, ineligible);
        return null;
      }
      return this.model('PosPaymentAttempt').findOneAndUpdate(filter,
        { $set: { status: 'pending', lease_owner: owner, lease_until: paymentLease(), next_check: new Date(Date.now() + 15_000) } }, { returnDocument: 'after' });
    });
    if (!claimed) return 'stale';
    try {
      if (claimed.provider === 'moniepoint') {
        const providerReference = await new MoniepointClient(claimed.account_snapshot, checkoutConfiguration().baseUrl, this.auditHttp(await this.auditedAttempt(claimed, correlationId))).open(claimed.merchant_reference, claimed.terminal_serial, claimed.amount_kobo);
        if (providerReference) await this.model('PosPaymentAttempt').updateOne(
          { _id: claimed._id, provider_reference: { $exists: false } },
          { $set: { provider_reference: providerReference } },
        );
      } else {
        throw new ProviderFailure(SQUAD_REMOVED, true);
      }
    } catch (error) {
      const definite = error instanceof ProviderFailure && error.definite;
      await this.atomic(async () => {
        const result = await this.model('PosPaymentAttempt').updateOne({
          _id: claimed._id, status: { $in: ACTIVE }, ...activeLease(owner),
        }, { $set: {
          status: definite ? 'failed' : 'unknown',
          review_reason: definite ? 'Provider declined this request. Use another method.' : 'Result unknown. Check the payment or confirm actual receipt before retrying.',
        } });
        if (result.matchedCount && definite && claimed.terminal_lock) {
          await this.model('PosTerminalLock').deleteOne({ _id: claimed.terminal_lock, attempt: claimed._id });
        }
      });
    } finally {
      await this.model('PosPaymentAttempt').updateOne({ _id: claimed._id, ...activeLease(owner) }, { $unset: { lease_owner: '', lease_until: '' } });
    }
    return 'dispatched';
  }

  private async dispatchIneligibility(row: any, attempt: any) {
    const hubId = String(row.hub);
    const deviceId = attempt.dispatch_device || row.device_id;
    const actorId = String(attempt.dispatch_actor || row.cashier);
    try {
      await this.actor({ sub: actorId, role: attempt.dispatch_role, hubId, deviceId }, row);
      if (actorId !== String(row.cashier) || deviceId !== row.device_id) {
        await this.actor({ sub: String(row.cashier), hubId, deviceId: row.device_id }, row);
      }
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      return 'The till, staff or location assignment changed before this payment request was sent.';
    }
    if (attempt.provider !== 'moniepoint') return SQUAD_REMOVED;
    const config = checkoutConfiguration();
    const mapping = config.terminals[deviceId];
    const account = mapping && config.accounts[mapping.accountKey];
    const snapshot = attempt.account_snapshot;
    if (process.env.MONIEPOINT_ENABLED !== 'true' || config.errors.length || mapping?.hubId !== hubId ||
      mapping.terminalSerial !== attempt.terminal_serial || mapping.accountKey !== attempt.account_key ||
      !account || !snapshot || account.businessId !== snapshot.businessId || account.businessOwnerId !== snapshot.businessOwnerId ||
      account.apiKeyEnv !== snapshot.apiKeyEnv || account.clientIdEnv !== snapshot.clientIdEnv || account.webhookSecretEnv !== snapshot.webhookSecretEnv) {
      return 'Moniepoint was disabled or its account or terminal assignment changed before this payment request was sent.';
    }
    return null;
  }

  async receiveMoniepoint(accountKey: string, raw: string, headers: Record<string, any>, trace?: WebhookTrace) {
    const config = checkoutConfiguration(), account = config.accounts[accountKey];
    if (!account) { trace?.rejected('unknown_account'); throw new BadRequestException('Unknown payment subscription'); }
    let evidence: TerminalEvidence | null;
    try { evidence = new MoniepointClient(account, config.baseUrl).webhook(raw, headers); }
    catch { trace?.rejected('invalid_signature_or_business'); throw new BadRequestException('Invalid payment webhook'); }
    trace?.verified(evidence);
    if (evidence) await this.enqueue('moniepoint', accountKey, evidence, trace?.correlationId);
    return { received: true };
  }

  private async enqueue(provider: string, account: string, evidence: any, correlationId?: string) {
    const attempt = evidence.reference ? await this.model('PosPaymentAttempt').findOne({ provider, account_key: account, merchant_reference: evidence.reference }) : null;
    const checkout = attempt ? await this.model('PosCheckout').findById(attempt.checkout) : null;
    // An unmatched Moniepoint event can still be scoped to its registered terminal.
    const mapping = Object.values(checkoutConfiguration().terminals).find(t => t.accountKey === account && t.terminalSerial === evidence.terminalSerial);
    try {
      const [saved] = await this.model('PosWebhookInbox').create([{ provider, account_key: account, event_id: evidence.eventId,
        evidence, correlation_id: isEventId(correlationId) ? correlationId : undefined,
        hub: checkout?.hub || mapping?.hubId, state: 'pending' }], { w: 'majority' });
      if (bullmqReconciliationEnabled()) eventLog('info', 'payment_webhook_persisted', {
        queue: paymentReconciliationQueue, provider, inboxId: String(saved._id),
        correlationId: saved.correlation_id || String(saved._id),
        hubId: saved.hub ? String(saved.hub) : undefined,
      });
    }
    catch (error: any) { if (error?.code !== 11000) throw error; }
  }

  async poll(attempt: any, correlationId?: string) {
    const scheduled = correlationId != null;
    if (attempt.status === 'queued') return this.dispatch(attempt, correlationId);
    const owner = randomUUID();
    const claimed = await this.model('PosPaymentAttempt').findOneAndUpdate({ _id: attempt._id, status: { $in: ACTIVE },
      ...(scheduled ? { next_check: attempt.next_check ?? null, lease_until: attempt.lease_until ?? null } : {}),
      $or: [{ lease_until: null }, { lease_until: { $lte: new Date() } }] },
      { $set: { lease_owner: owner, lease_until: paymentLease() } }, { returnDocument: 'after' });
    if (!claimed) return 'stale';
    try {
      let event: any;
      if (claimed.provider === 'moniepoint') event = await new MoniepointClient(claimed.account_snapshot, checkoutConfiguration().baseUrl, this.auditHttp(await this.auditedAttempt(claimed, correlationId))).check(claimed.merchant_reference);
      else {
        // Squad was removed: stop checking a request left open and leave it to manual confirmation.
        const result = await this.model('PosPaymentAttempt').updateOne({ _id: claimed._id, status: { $in: ACTIVE }, ...activeLease(owner) },
          { $set: { status: 'failed', review_reason: SQUAD_REMOVED } });
        return result.matchedCount ? 'checked' : 'stale';
      }
      const reason = await this.apply(claimed, event, owner);
      const resetFailures = () => this.model('PosPaymentAttempt').updateOne(
        { _id: claimed._id, ...activeLease(owner) }, { $set: { failures: 0 } });
      if (reason) {
        return await this.atomic(async () => {
          if (!(await resetFailures()).matchedCount) return 'stale';
          const checkout = await this.model('PosCheckout').findById(claimed.checkout);
          await this.storePollReview(claimed, checkout?.hub, event, reason);
          return 'review';
        });
      }
      return (await resetFailures()).matchedCount ? 'checked' : 'stale';
    } catch {
      const result = await this.model('PosPaymentAttempt').updateOne({ _id: claimed._id, status: { $in: ACTIVE }, ...activeLease(owner) },
        { $inc: { failures: 1 }, $set: { status: 'unknown', review_reason: 'Provider status is unavailable. The original request may still complete.' } });
      return result.matchedCount ? 'deferred' : 'stale';
    } finally {
      const backoff = Math.min(300_000, settingMilliseconds('MONIEPOINT_STATUS_POLL_INTERVAL_MS', 15_000) * 2 ** Math.min(claimed.failures || 0, 5));
      await this.model('PosPaymentAttempt').updateOne({ _id: claimed._id, ...activeLease(owner) }, { $set: { next_check: new Date(Date.now() + backoff) }, $unset: { lease_owner: '', lease_until: '' } });
    }
  }

  private async storePollReview(attempt: any, hub: Types.ObjectId | undefined, event: TerminalEvidence, reason: string) {
    const result = await this.model('PosWebhookInbox').updateOne({
      provider: attempt.provider, account_key: attempt.account_key,
      event_id: `poll:${attempt.merchant_reference}:${event.transactionReference || 'review'}`,
    }, { $setOnInsert: { evidence: event, hub, state: 'review', review_reason: reason } }, { upsert: true });
    if (result.upsertedId && hub) await this.notifyReview(result.upsertedId, hub);
  }

  private notifyReview(id: unknown, hub: Types.ObjectId) {
    return saveLiveNotice(this.db, { sourceKey: `payment-review:${id}`,
      audience: { kind: 'location-role', hubId: String(hub), role: 'pos-admin' },
      kind: 'payment-review', title: 'Payment needs review' });
  }

  private async apply(attempt: any, event: TerminalEvidence, pollOwner?: string): Promise<string | null> {
    return this.atomic(async () => {
      const row = await this.lock(attempt.checkout);
      const current = await this.model('PosPaymentAttempt').findById(attempt._id);
      if (!current) return 'Payment attempt is missing';
      if (event.reference !== current.merchant_reference || (current.provider === 'moniepoint' &&
        (event.terminalSerial !== current.terminal_serial || event.businessOwnerId !== current.account_snapshot.businessOwnerId ||
        (event.businessId != null && event.businessId !== current.account_snapshot.businessId)))) return 'Payment reference, business or terminal does not match';
      if (current.provider === 'moniepoint' && event.transactionReference && !current.provider_reference) {
        await this.model('PosPaymentAttempt').updateOne(
          { _id: current._id, provider_reference: { $exists: false } },
          { $set: { provider_reference: event.transactionReference } },
        );
      }
      if (event.status === 'pending') return null;
      const updateNonSettlement = (changes: Record<string, unknown>) => this.model('PosPaymentAttempt').updateOne(
        { _id: current._id, ...(pollOwner ? activeLease(pollOwner) : {}) }, { $set: changes });
      if (event.status === 'failed') {
        if (current.status === 'paid' || !(await updateNonSettlement({ status: 'failed' })).matchedCount) return null;
        // The terminal chooses the payment method. A timed cancellation with no
        // response code and no known card method is the observed expiry signal.
        if (current.provider === 'moniepoint' && event.terminalCancelled && event.method !== 'Card' &&
          Date.now() - +new Date(current.createdAt) >= TRANSFER_GRACE_MS - 15_000 &&
          row.kind === 'sale' && row.mode === 'full_payment' && row.status === 'awaiting' && !row.transfer_grace_until &&
          // Only a request for the whole sale, with no other part taken: a split sale is never turned into credit.
          current.amount_kobo === row.due_kobo && !(row.superseded_attempts || []).includes(String(current._id)) &&
          !storedParts(row).some(p => ['confirmed', 'under_review'].includes(p.status))) {
          row.transfer_grace_until = new Date(Date.now() + TRANSFER_GRACE_MS);
          await row.save();
        }
        if (current.terminal_lock) await this.model('PosTerminalLock').deleteOne({ _id: current.terminal_lock, attempt: current._id });
        return null;
      }
      if (event.status !== 'paid' || current.payable_kobo == null || event.currency !== 'NGN' || !Number.isSafeInteger(event.amountKobo) || event.amountKobo !== current.payable_kobo || !event.transactionReference || !event.method) {
        const reason = 'Payment needs amount, reference or status reconciliation';
        const updated = await updateNonSettlement({ status: current.status === 'paid' ? 'paid' : 'review', review_reason: reason });
        return updated.matchedCount ? reason : null;
      }
      const paidReview = async (reason: string) => {
        // Valid paid evidence remains durable even if the poll lease expired.
        if (pollOwner) await this.storePollReview(current, row.hub, event, reason);
        return reason;
      };
      if (current.provider === 'moniepoint' && event.paidAt) {
        await this.model('PosPaymentAttempt').updateOne(
          { _id: current._id, provider_paid_at: { $exists: false } },
          { $set: { provider_paid_at: event.paidAt } },
        );
      }
      const unique = { provider: current.provider, account_key: current.account_key, transaction_reference: event.transactionReference };
      const previous = await this.model('PosProviderTransaction').findOne(unique);
      if (previous && String(previous.checkout) !== String(row._id)) return paidReview('Payment was already allocated to another checkout');
      const otherTransaction = await this.model('PosProviderTransaction').exists({ provider: current.provider, account_key: current.account_key,
        merchant_reference: current.merchant_reference, transaction_reference: { $ne: event.transactionReference } });
      if (!previous) await this.model('PosProviderTransaction').create([{ ...unique, checkout: row._id, merchant_reference: event.reference, amount_kobo: event.amountKobo }]);
      current.status = 'paid'; await current.save();
      if (current.terminal_lock) await this.model('PosTerminalLock').deleteOne({ _id: current.terminal_lock, attempt: current._id });
      if (otherTransaction) return paidReview('More than one provider transaction paid the same request');
      const attemptId = String(current._id);
      const counted = storedParts(row).some(p => p.attempt_id === attemptId && p.status === 'confirmed');
      if (row.status === 'completed') {
        if (row.settled_attempt === attemptId || counted) return null;
        return paidReview('Additional payment arrived after another collection completed this checkout');
      }
      if (row.status === 'cancelled') return paidReview('Payment arrived after cancellation');
      if (counted) return null;
      if (row.kind === 'repayment') {
        const credit = await this.model('CreditRecord').findById(row.credit);
        if (credit?.archived_at) return paidReview('The credit was archived before this payment arrived');
        if (!credit || ['Clear', 'Voided'].includes(credit.status) || kobo(credit.amount_owed) < row.due_kobo) return paidReview('Outstanding credit changed before this payment arrived');
      }
      if (!(await this.takeMoniepointPart(row, current, event.method))) {
        return paidReview('Additional payment arrived after another collection completed this checkout');
      }
      await this.settle(row, 'provider', current);
      return null;
    });
  }

  /**
   * Records a paid Moniepoint attempt as a confirmed part. If the cashier had already taken that money another
   * way and it's still with the reviewers, Moniepoint settles it instead (as before split payments): those
   * review parts stop counting. Returns false when the money doesn't fit, so it goes to reconciliation.
   */
  private async takeMoniepointPart(row: any, attempt: any, method?: string) {
    const parts = this.ensureParts(row), attemptId = String(attempt._id);
    const wasSuperseded = (row.superseded_attempts || []).includes(attemptId);
    if (wasSuperseded) {
      row.superseded_attempts = row.superseded_attempts.filter((id: string) => id !== attemptId);
      row.markModified('superseded_attempts');
    }
    const amount = attempt.amount_kobo;
    const others = allParts(row, (await this.model('PosPaymentAttempt').find({ checkout: row._id, status: { $in: ACTIVE }, _id: { $ne: attempt._id } })
      .select('status amount_kobo merchant_reference method createdAt').lean()) as any[]);
    let room = partTotals(row.due_kobo, others).remainingKobo;
    const now = new Date();
    if (room < amount) {
      const review = row.payment_review;
      const replaceable = parts.filter(p => p.status === 'under_review' && p.channel === 'review' &&
        !(review?.state === 'deciding' && review.decision?.submission_id === p.review_submission_id)).reverse();
      const replaced: PaymentPart[] = [];
      for (const part of replaceable) { if (room >= amount) break; replaced.push(part); room += part.amount_kobo; }
      if (room < amount) {
        if (wasSuperseded) { row.superseded_attempts = [...(row.superseded_attempts || []), attemptId]; }
        return false;
      }
      for (const part of replaced) {
        Object.assign(part, { status: 'cancelled', note: 'Moniepoint paid this instead' });
        const submission = review?.submissions?.find((s: any) => s.id === part.review_submission_id);
        if (submission && !submission.decision) Object.assign(submission, { decision: 'approved', decision_reason: 'Moniepoint confirmed the payment',
          decided_by: null, decided_by_name: 'Moniepoint', decided_at: now });
      }
      if (replaced.length) row.markModified('payment_review');
    }
    parts.push({ id: partId(), method: (method === 'Card' ? 'Card' : 'Transfer'), channel: 'moniepoint', amount_kobo: amount, status: 'confirmed',
      reference: attempt.merchant_reference, attempt_id: attemptId, confirmed_at: now, confirmed_by: null, confirmed_by_name: 'Moniepoint' });
    row.markModified('parts');
    return true;
  }

  /**
   * After a part changes: completes the sale once the confirmed parts add up to the amount due; otherwise
   * sends it to payment review when nothing is left to collect and a part is with the reviewers.
   */
  private async settle(row: any, source: string, attempt?: any) {
    const { parts, totals } = await this.parts(row);
    if (totals.paidKobo >= row.due_kobo) return this.complete(row, attempt, source);
    const underReview = parts.some(p => p.status === 'under_review');
    if (totals.remainingKobo === 0 && underReview && row.status !== 'payment_review') {
      row.status = 'payment_review'; row.transfer_grace_until = undefined;
    }
    if (row.status === 'payment_review') row.receipt = await this.provisionalReceipt(row, parts);
    this.refreshReviewState(row, totals.remainingKobo);
    await this.syncOfflineSale(row, parts);
    await row.save();
  }

  /** The receipt the customer leaves with while a part is with the reviewers. */
  private provisionalReceipt(row: any, parts: PaymentPart[]) {
    const counted = parts.filter(p => p.status === 'confirmed' || p.status === 'under_review');
    const single = counted.length === 1 ? counted[0] : undefined;
    return this.receiptFor(row, receiptPayments(counted, row.credit_kobo), 'payment_review', {
      provider: single ? 'manual' : 'split', checkoutReference: single?.reference, feeKobo: 0, paidKobo: row.due_kobo,
      confirmedAt: null, confirmationSource: 'payment_review', actualMethod: single?.method });
  }

  /** The review's state from its submissions: waiting while any is undecided, rejected while a rejected part is still to pay. */
  private refreshReviewState(row: any, remainingKobo: number) {
    const review = row.payment_review;
    if (!review || review.state === 'deciding') return;
    const submissions = review.submissions || [];
    const before = review.state;
    if (submissions.some((s: any) => !s.decision)) review.state = 'waiting';
    else {
      const last = [...submissions].filter((s: any) => s.decided_at).sort((a: any, b: any) => +new Date(a.decided_at) - +new Date(b.decided_at)).at(-1);
      review.state = last?.decision === 'rejected' && remainingKobo > 0 ? 'rejected' : last?.decision === 'cancelled' ? 'cancelled' : 'approved';
    }
    if (review.state !== before) { review.updated_at = new Date(); row.markModified('payment_review'); }
  }

  /**
   * Cash the cashier counted and kept: a confirmed part of `amountKobo`, which may be a little over what's still
   * to pay (a debt with kobo in it can't be paid exactly); the extra is listed as overpaid straight away. Cash may
   * take over a live Moniepoint request (the customer paid another way). Safe to retry with the same clientPartId.
   */
  async manual(user: PosJwtPayload, id: string, input: any) {
    const checkout = await this.row(user, id);
    const received = money(input.amountKobo);
    if (REVIEW_METHODS.includes(input.actualMethod)) throw new BadRequestException(SEND_FOR_REVIEW);
    if (input.confirmed !== true || input.actualMethod !== 'Cash' ||
      !String(input.account || '').trim() || !String(input.reason || '').trim()) throw new BadRequestException('Confirm the amount, actual method/account and reason');
    const clientPartId = text(input.clientPartId, 150) || undefined;
    const { staff } = await this.actor(user, checkout);
    await this.atomic(async () => {
      const row = await this.lock(id);
      if (clientPartId && storedParts(row).some(p => p.client_part_id === clientPartId)) return;
      // An old till repeating its one full payment after it completed.
      if (row.status === 'completed' && !clientPartId) return;
      if (!collecting(row)) throw new ConflictException('This checkout cannot be confirmed');
      if (input.attemptId) {
        if (!Types.ObjectId.isValid(input.attemptId)) throw new BadRequestException('Invalid payment attempt');
        const attempt = await this.model('PosPaymentAttempt').findOne({ _id: input.attemptId, checkout: row._id });
        if (!attempt || attempt.status === 'queued' || attempt.payable_kobo == null) throw new BadRequestException('This attempt is not ready for confirmation; choose another account if money arrived elsewhere');
        // Cash is never a Moniepoint card or transfer.
        throw new BadRequestException('The received method does not match this attempt; choose another account');
      }
      const { parts } = await this.parts(row);
      const fit = fitPartWithExtra(row.due_kobo, parts, received);
      if (!fit.ok) throw new BadRequestException(fit.reason);
      const now = new Date(), account = String(input.account).trim(), reason = String(input.reason).trim();
      const externalReference = String(input.externalReference || '').trim();
      row.manual = { actor: user.sub, actualMethod: input.actualMethod, account, reason, externalReference, amountKobo: fit.countedKobo, at: now, attemptId: null };
      await this.supersede(row, fit.replace);
      const part: PaymentPart = { id: partId(), client_part_id: clientPartId, method: 'Cash', channel: 'manual', amount_kobo: fit.countedKobo,
        ...(fit.overpaidKobo > 0 ? { overpaid_kobo: fit.overpaidKobo } : {}),
        status: 'confirmed', reference: externalReference || undefined, account, reason, confirmed_at: now,
        confirmed_by: new Types.ObjectId(user.sub), confirmed_by_name: staff.full_name };
      await this.extraToDebt(row, part);
      row.manual.amountKobo = part.amount_kobo;
      this.ensureParts(row).push(part);
      await this.listOverpaid(row, part);
      await this.settle(row, 'manual');
    });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  private async complete(row: any, attempt: any, source: string) {
    if (row.status === 'completed') return;
    const confirmed = (Array.isArray(row.parts) ? row.parts : []).filter((p: PaymentPart) => p.status === 'confirmed') as PaymentPart[];
    const payments = receiptPayments(confirmed, row.credit_kobo).map(({ partId: _, ...p }) => p);
    const single = confirmed.length === 1 ? confirmed[0] : undefined;
    const method: string = single?.method ?? (confirmed.length ? 'Mixed' : 'Credit');
    if (row.kind === 'sale' && row.offline) {
      // Offline mode phase 4: the sale was recorded when the till synced; it is now fully paid.
      await this.syncOfflineSale(row, confirmed);
    } else if (row.kind === 'sale') {
      if (row.reservation_state !== 'held') throw new ConflictException('Stock reservation needs reconciliation');
      await this.pos.releasePayment(row.allocations);
      const actor: PosJwtPayload = { sub: String(row.cashier), role: 'cashier', hubId: String(row.hub), deviceId: row.device_id };
      // Every part goes on the sale, with who confirmed it and when (the CRM sale shows them).
      const salePayments = [...confirmed.map(p => ({ method: p.method, amount: p.amount_kobo, reference: p.reference, channel: p.channel,
        confirmedBy: p.confirmed_by ? String(p.confirmed_by) : undefined, confirmedByName: p.confirmed_by_name, at: p.confirmed_at })),
      ...(row.credit_kobo > 0 ? [{ method: 'Credit', amount: row.credit_kobo }] : [])];
      const created = await this.pos.createSale(actor, { ...row.sale_payload, createdAt: row.createdAt.toISOString(), clientSaleId: row.client_sale_id, payments: salePayments }, row.snapshot);
      row.sale_id = created.data._id;
      await this.model('Sale').updateOne({ _id: row.sale_id }, { $set: { payment_mode: row.mode === 'full_payment' ? 'Full Payment' : row.mode === 'partial_credit' ? 'Partial Credit' : 'Full Credit',
        amount_paid: row.due_kobo / 100, status: row.credit_kobo ? 'Pending' : 'Paid', due_date: row.due_date } });
      if (row.credit_kobo) {
        const [credit] = await this.model('CreditRecord').create([{ customer: row.customer, customer_name: row.customer_name, sale: row.sale_id,
          sale_reference: String(row.sale_id), amount_owed: row.credit_kobo / 100, original_amount: row.credit_kobo / 100,
          date_issued: new Date(), due_date: row.due_date, status: creditStatus(row.credit_kobo, row.due_date) }]);
        row.credit = credit._id;
        await this.model('Sale').updateOne({ _id: row.sale_id }, { $set: { credit_record: credit._id } });
      }
      // The CRM works out a customer's orders and spend from their sales; nothing to store here.
      row.reservation_state = 'consumed';
    } else {
      // Write fence serializes with CRM's transaction-backed repayment path.
      const credit = await this.model('CreditRecord').findOneAndUpdate({ _id: row.credit }, { $inc: { __v: 1 } }, { returnDocument: 'after' });
      if (credit?.archived_at) throw new ConflictException(ARCHIVED_CREDIT);
      if (!credit || ['Clear', 'Voided'].includes(credit.status) || kobo(credit.amount_owed) < row.due_kobo) throw new ConflictException('Outstanding credit changed; reconcile this payment');
      const balance = kobo(credit.amount_owed) - row.due_kobo;
      credit.amount_owed = balance / 100; credit.status = creditStatus(balance, credit.due_date); credit.last_payment_date = new Date();
      // One credit payment per part, so the CRM's payments by method add up; the balance falls by the total.
      let after = balance + row.due_kobo;
      confirmed.forEach((part, index) => {
        after -= part.amount_kobo;
        credit.payments.push({ date: new Date(), amount: part.amount_kobo / 100, method: part.method, recorded_by: row.cashier, recorded_by_name: row.cashier_name,
          note: part.channel === 'moniepoint' ? 'POS payment' : part.reason || row.manual?.reason || 'POS payment',
          reference_id: index === 0 ? `pos:${row._id}` : `pos:${row._id}:${index + 1}`, balance_after: Math.max(after, balance) / 100 });
      });
      if (balance === 0) credit.repayment_timelines.push(Math.max(0, Math.floor((Date.now() - new Date(credit.date_issued).getTime()) / 86400000)));
      await credit.save(); row.credit_kobo = balance;
    }
    const now = new Date();
    const split = confirmed.length > 1;
    const singleAttempt = single?.channel === 'moniepoint' ? attempt : undefined;
    row.receipt = await this.receiptFor(row, payments, 'completed', {
      provider: split ? 'split' : singleAttempt?.provider || (row.mode === 'full_credit' || !confirmed.length ? 'credit' : 'manual'),
      checkoutReference: split ? undefined : singleAttempt?.merchant_reference || single?.reference || row.manual?.externalReference,
      feeKobo: singleAttempt?.fee_kobo ?? 0, paidKobo: row.due_kobo + (singleAttempt?.fee_kobo || 0), confirmedAt: now.toISOString(), confirmationSource: source,
      actualMethod: split ? undefined : method, account: split || single?.channel === 'moniepoint' ? undefined : row.manual?.account,
    });
    // A payment waiting for review is settled, whether a reviewer approved it or Moniepoint paid after all.
    if (row.payment_review && OPEN_REVIEW_STATES.includes(row.payment_review.state)) {
      const review = row.payment_review;
      for (const open of review.submissions || []) {
        if (source !== 'review' && !open.decision) Object.assign(open, { decision: 'approved', decision_reason: 'Moniepoint confirmed the payment', decided_by: null, decided_by_name: 'Moniepoint', decided_at: now });
      }
      review.state = 'approved'; review.updated_at = now; delete review.decision; delete review.error;
      row.markModified('payment_review');
    }
    row.transfer_grace_until = undefined;
    row.status = 'completed'; row.settled_attempt = attempt ? String(attempt._id) : undefined; row.confirmed_at = now; row.confirmation_source = source;
    await row.save();
    await this.closeUnsentAttempts(row._id);
    if (row.due_kobo > 0 && ['provider', 'manual', 'review'].includes(source)) await saveLiveNotice(this.db, {
      sourceKey: `payment-confirmed:${row._id}`, audience: { kind: 'till', hubId: String(row.hub), tillId: row.device_id },
      kind: 'payment-confirmed', title: 'Payment confirmed', reference: row.client_sale_id,
    });
  }

  /**
   * Offline mode phase 3: the till lost the network after this checkout was made and took cash
   * offline under the same clientSaleId. Runs inside the offline sale's transaction: releases the
   * stock the checkout still holds, lets `record` make the sale, then closes the checkout as
   * completed so no second sale is made. Returns false when there is no open checkout to complete.
   */
  async completeOffline(clientSaleId: string, hubId: string, deviceId: string, record: (payments: OfflinePayments) => Promise<{ sale: any; snapshot: any }>,
    offline: OfflineSaleInput): Promise<{ saleId: Types.ObjectId; checkoutId?: Types.ObjectId } | false> {
    const found = await this.model('PosCheckout').findOne({ client_sale_id: clientSaleId }).select('_id hub device_id status kind').lean();
    if (!found || found.kind !== 'sale' || ['completed', 'cancelled'].includes(found.status)) return false;
    if (String(found.hub) !== hubId || found.device_id !== deviceId) throw new ForbiddenException('This sale belongs to another location or till');
    const row = await this.lock(found._id);
    if (row.status === 'completed' || row.status === 'cancelled') return false;
    // Money confirmed online before the network went stays; the offline payments only cover the rest.
    const priorKobo = this.ensureParts(row).filter(p => p.status === 'confirmed').reduce((sum, p) => sum + p.amount_kobo, 0);
    const payments = offlineRest(offline.totalKobo, priorKobo, offline.payments);
    if ('error' in payments) throw new BadRequestException(payments.error);
    const held = row.reservation_state === 'held';
    if (held) await this.pos.releasePayment(row.allocations);
    const made = await record(payments);
    const saleId = made.sale._id;
    if (held) row.reservation_state = 'consumed';
    // Offline mode phase 4: paid (partly) by transfer/card offline, or partly paid online already: the checkout
    // keeps its parts and settles from them (payment review while anything is under review).
    if (payments.reviews.length || priorKobo > 0) {
      await this.closeUnsentAttempts(row._id);
      const { payments: _, ...input } = offline;
      return { saleId, checkoutId: await this.openOfflineReview({ ...input, cashKobo: payments.cashKobo, reviews: payments.reviews, sale: made.sale, snapshot: made.snapshot }, row) };
    }
    const now = new Date();
    if (row.payment_review && OPEN_REVIEW_STATES.includes(row.payment_review.state)) {
      Object.assign(row.payment_review, { state: 'cancelled', updated_at: now, error: 'Paid in cash while the till was offline' });
      row.markModified('payment_review');
    }
    row.sale_id = saleId; row.transfer_grace_until = undefined;
    row.status = 'completed'; row.confirmed_at = now; row.confirmation_source = 'offline';
    await row.save();
    await this.closeUnsentAttempts(row._id);
    return { saleId };
  }

  /**
   * Offline mode phase 4 (specs/pos-offline-phase-4-offline-transfer-card.md): a sale the till made offline
   * and paid partly or wholly by transfer/card. Runs inside the offline sale's transaction, after the sale is
   * recorded (its stock is gone: nothing is held). The checkout gets a confirmed part for the cash and one
   * part under review per transfer/card payment, each with its submission (reference now, the photo later on
   * POST /pos/checkouts/:id/payment-review with the same clientSubmissionId). Reviewers then approve, reject or
   * cancel as for any till payment. `existing` is an online checkout the till made before the network went.
   */
  async openOfflineReview(input: OfflineReviewInput & { sale: any; snapshot: any }, existing?: any): Promise<Types.ObjectId> {
    const now = new Date();
    const { sale } = input;
    const cashierId = new Types.ObjectId(String(input.cashier._id));
    const row = existing ?? new (this.model('PosCheckout'))({
      client_sale_id: sale.client_sale_id, kind: 'sale', hub: sale.hub, device_id: sale.device_id,
      cashier: cashierId, cashier_name: input.cashier.full_name, customer: sale.customer ?? undefined, customer_name: sale.customer_name,
      mode: 'full_payment', total_kobo: input.totalKobo, due_kobo: input.totalKobo, credit_kobo: 0, status: 'awaiting', reservation_state: 'consumed',
      sale_payload: { clientSaleId: sale.client_sale_id, customerId: sale.customer ? String(sale.customer) : undefined, customerName: sale.customer_name,
        cashierName: input.cashier.full_name, deviceId: sale.device_id, hubId: String(sale.hub), shiftId: input.shiftId },
    });
    row.offline = { recorded_at: input.recordedAt, synced_at: now };
    row.sale_id = sale._id; row.snapshot = input.snapshot; row.reservation_state = 'consumed';
    row.total_kobo = input.totalKobo; row.due_kobo = input.totalKobo; row.credit_kobo = 0; row.mode = 'full_payment';
    row.transfer_grace_until = undefined;
    if (!existing) row.parts = [];
    const parts: PaymentPart[] = existing ? this.ensureParts(row) : row.parts;
    const review = row.payment_review || { submissions: [], opened_at: now };
    // What the till sent online before the network went is replaced by what it took offline.
    for (const part of parts) if (part.status === 'under_review') Object.assign(part, { status: 'cancelled', note: 'Replaced by the till\'s offline sale' });
    for (const s of review.submissions) if (!s.decision) Object.assign(s, { decision: 'cancelled', decision_reason: 'Replaced by the till\'s offline sale', decided_by: null, decided_by_name: 'Till (offline sale)', decided_at: now });
    // Parts confirmed online stay, so the offline cash is only what was still to pay.
    const priorKobo = parts.filter(p => p.status === 'confirmed').reduce((sum, p) => sum + p.amount_kobo, 0);
    if (input.cashKobo > 0) parts.push({ id: partId(), client_part_id: `${sale.client_sale_id}:offline-cash`, method: 'Cash', channel: 'manual', amount_kobo: input.cashKobo,
      status: 'confirmed', account: 'Cash (offline)', confirmed_at: input.recordedAt, confirmed_by: cashierId, confirmed_by_name: input.cashier.full_name,
      reason: priorKobo > 0 ? `Taken while the till was offline, for the rest after ${naira(priorKobo)} paid online` : 'Taken while the till was offline' });
    const submitted: Array<{ clientSubmissionId: string; submissionId: string }> = [];
    for (const payment of input.reviews) {
      const submissionId = randomUUID();
      const part: PaymentPart = { id: partId(), client_part_id: payment.clientSubmissionId, method: payment.method, channel: 'review', amount_kobo: payment.amountKobo,
        status: 'under_review', reference: payment.reference, review_submission_id: submissionId };
      parts.push(part);
      review.submissions.push({ id: submissionId, client_submission_id: payment.clientSubmissionId, method: payment.method, amount_kobo: payment.amountKobo,
        reference: payment.reference, submitted_by: cashierId, submitted_by_name: input.cashier.full_name, submitted_at: now, part_id: part.id,
        offline: true, recorded_at: input.recordedAt, ...(payment.hasPhoto ? { photo_pending: true } : {}) });
      submitted.push({ clientSubmissionId: payment.clientSubmissionId, submissionId });
    }
    if (input.reviews.length) {
      review.state = 'waiting'; review.updated_at = now; review.offline = true; delete review.decision; delete review.error;
      row.payment_review = review;
    } else if (row.payment_review && OPEN_REVIEW_STATES.includes(row.payment_review.state)) {
      // Cash only offline, after a part paid online: nothing is left to review.
      Object.assign(row.payment_review, { state: 'cancelled', updated_at: now, error: 'Paid in cash while the till was offline' });
    }
    if (row.payment_review) row.markModified('payment_review');
    row.markModified('parts');
    await this.settle(row, input.reviews.length ? 'payment_review' : 'offline');
    for (const [index, payment] of input.reviews.entries()) {
      await this.db.db!.collection('crm_event_outbox').insertOne({
        eventId: randomUUID(), type: 'pos.payment_review.submitted.v1', status: 'pending', generation: 0, attempts: 0,
        occurredAt: now, nextDispatchAt: now, dedupeKey: `pos-payment-review:${row._id}:${submitted[index].submissionId}`,
        payload: { checkout_id: String(row._id), submission_id: submitted[index].submissionId, hub: String(row.hub), client_sale_id: row.client_sale_id,
          customer_name: row.customer_name, cashier_name: row.cashier_name, submitted_by: String(cashierId), method: payment.method, amount_kobo: payment.amountKobo,
          has_photo: payment.hasPhoto, has_reference: Boolean(payment.reference), resubmission: false, offline: true },
      }, { session: this.session() });
    }
    return row._id;
  }

  /**
   * An offline checkout's sale follows its parts: payments are the parts that count (confirmed or under
   * review), amount_paid the confirmed ones, and it stays Pending while anything is unconfirmed.
   */
  private async syncOfflineSale(row: any, parts: PaymentPart[]) {
    if (!row.offline || !row.sale_id) return;
    const counted = parts.filter(p => p.status === 'confirmed' || p.status === 'under_review');
    const paid = counted.filter(p => p.status === 'confirmed').reduce((sum, p) => sum + p.amount_kobo, 0);
    const underReview = counted.some(p => p.status === 'under_review');
    const done = paid >= row.due_kobo;
    await this.model('Sale').updateOne({ _id: row.sale_id, status: { $ne: 'Voided' } }, {
      $set: { payments: counted.map(p => ({ method: saleMethod(p.method), amount: p.amount_kobo / 100, reference: p.reference, channel: p.channel,
        confirmed_by: p.status === 'confirmed' && p.confirmed_by && Types.ObjectId.isValid(String(p.confirmed_by)) ? new Types.ObjectId(String(p.confirmed_by)) : undefined,
        confirmed_by_name: p.status === 'confirmed' ? p.confirmed_by_name : undefined, at: p.confirmed_at,
        ...(p.status === 'under_review' ? { status: 'under_review' } : {}) })),
        payment_type: salePaymentType(counted.map(p => ({ method: p.method }))) ?? 'Cash',
        amount_paid: Math.min(paid, row.due_kobo) / 100, status: done ? 'Paid' : 'Pending',
        ...(underReview ? { payment_under_review: true } : {}) },
      ...(underReview ? {} : { $unset: { payment_under_review: '' } }),
    }, { session: this.session() });
  }

  /** The receipt the till prints: final once completed, marked PAYMENT UNDER REVIEW while a reviewer checks the money. */
  private async receiptFor(row: any, payments: any[], status: 'completed' | 'payment_review', receiptPayment: Record<string, unknown>) {
    const snap = row.snapshot;
    const originHub = await this.model('Hub').findById(row.hub).lean();
    const originDevice = await this.model('PosDevice').findOne({ device_id: row.device_id, hub: row.hub }).lean();
    return {
      origin: { storeName: originHub?.hub_name, deviceLabel: originDevice?.label },
      id: row.client_sale_id, deviceId: row.device_id, storeId: String(row.hub), hubId: String(row.hub), cashierId: String(row.cashier), cashierName: row.cashier_name,
      customerId: row.customer ? String(row.customer) : undefined, customerName: row.customer_name, shiftId: row.sale_payload?.shiftId,
      kind: row.kind, paymentMode: row.mode, creditBalanceKobo: row.credit_kobo, dueDate: row.due_date, creditId: row.credit ? String(row.credit) : undefined,
      lines: snap ? snap.lines.map((line: any) => ({ productId: String(line.product._id), name: line.name, sku: line.product.sku,
        unit: line.saleUnit, saleUnit: line.saleUnit, qty: line.quantity, unitPrice: line.unitPriceKobo, discount: line.discountKobo,
        lineTotal: lineKobo(line.unitPriceKobo, line.quantity) - line.discountKobo, batchNumber: line.batchNumber,
        saleWeightKg: line.saleWeightKg })) : [],
      subtotal: snap?.subtotal ?? row.total_kobo, discount: snap?.discount || 0, tax: snap?.tax || 0,
      taxRatePct: snap?.taxRatePct, taxInclusive: snap?.taxInclusive, total: row.total_kobo, payments, change: 0, status, createdAt: row.createdAt || new Date(), syncState: 'synced',
      receiptPayment,
    };
  }

  /**
   * Sends a card, transfer or other payment to the CRM for review, with a reference, a receipt photo or both.
   * The stock stays held and no sale exists until a reviewer approves. Safe to retry with the same clientSubmissionId.
   */
  async submitForReview(user: PosOutboxActor, id: string, input: any, photo?: UploadedPhoto) {
    const clientId = text(input.clientSubmissionId, 150);
    if (!clientId) throw new BadRequestException('clientSubmissionId is required');
    // Offline mode phase 4: the till's outbox sends an offline payment's receipt photo here, with the
    // cashier's session or the till's device token. The submission was made when the sale synced.
    if (isDeviceToken(user)) return this.attachOfflinePhoto(user, id, clientId, photo);
    const known = (row: any) => (row.payment_review?.submissions || []).some((s: any) => s.client_submission_id === clientId);
    // Any cashier signed in on the till that took it may send it (the outbox sends with whoever is signed in).
    const offline = Types.ObjectId.isValid(id) ? await this.model('PosCheckout').findById(id).select('offline payment_review').lean() : null;
    if (offline?.offline && known(offline)) return this.attachOfflinePhoto(user, id, clientId, photo);
    const checkout = await this.row(user, id);
    if (known(checkout)) return this.view(checkout);
    const method = String(input.method || '');
    if (!REVIEW_METHODS.includes(method)) throw new BadRequestException('Choose transfer, card or other');
    const amount = money(typeof input.amountKobo === 'string' && /^\d+$/.test(input.amountKobo) ? Number(input.amountKobo) : input.amountKobo);
    const reference = text(input.reference, 120), note = text(input.note, 500);
    const photoType = photo ? checkReceiptPhoto(photo) : undefined;
    if (!reference && !photo) throw new BadRequestException('Enter the payment reference or take a photo of the receipt');
    const canSubmit = async (row: any) => {
      if (!collecting(row)) throw new ConflictException('This checkout cannot be sent for review');
      // Split payments: this part only, no more than what's still to pay (it may take over a live Moniepoint request).
      // A round figure a little over is accepted; only what's owed counts (specs/pos-overpayment.md).
      const fit = fitPartWithExtra(row.due_kobo, (await this.parts(row)).parts, amount);
      if (!fit.ok) throw new BadRequestException(fit.reason);
      return fit;
    };
    await canSubmit(checkout);
    const { staff } = await this.actor(user, checkout);
    const submissionId = randomUUID();
    const photoKey = photoType ? receiptPhotoKey(String(checkout._id), submissionId, photoType) : undefined;
    // Stored before the database write; a photo left behind by a failed write is harmless and private.
    if (photo && photoType && photoKey) await storeReceiptPhoto(photoKey, photoType, photo.buffer);
    await this.atomic(async () => {
      const row = await this.lock(id);
      if (known(row)) return;
      const { replace, countedKobo, overpaidKobo } = await canSubmit(row);
      const overpaid = overpaidKobo > 0 ? { overpaid_kobo: overpaidKobo } : {};
      const now = new Date();
      const parts = this.ensureParts(row);
      const review = row.payment_review || { submissions: [], opened_at: now };
      // Sent again after a rejection (a second part of a split sale is not a resubmission).
      const resubmission = review.state === 'rejected';
      const part: PaymentPart = { id: partId(), client_part_id: clientId, method: method as PartMethod, channel: 'review', amount_kobo: countedKobo,
        status: 'under_review', reference: reference || undefined, review_submission_id: submissionId, ...overpaid };
      parts.push(part);
      review.submissions.push({ id: submissionId, client_submission_id: clientId, method, amount_kobo: countedKobo, ...overpaid,
        reference: reference || undefined, note: note || undefined, photo_key: photoKey, photo_type: photoType,
        submitted_by: new Types.ObjectId(user.sub), submitted_by_name: staff.full_name, submitted_at: now, part_id: part.id });
      review.state = 'waiting'; review.updated_at = now; delete review.decision; delete review.error;
      row.payment_review = review; row.markModified('payment_review');
      row.transfer_grace_until = undefined;
      // Nothing new should reach the terminal for money the cashier says the customer paid another way.
      await this.supersede(row, replace);
      await this.settle(row, 'payment_review');
      await this.db.db!.collection('crm_event_outbox').insertOne({
        eventId: randomUUID(), type: 'pos.payment_review.submitted.v1', status: 'pending', generation: 0, attempts: 0,
        occurredAt: now, nextDispatchAt: now, dedupeKey: `pos-payment-review:${row._id}:${submissionId}`,
        payload: { checkout_id: String(row._id), submission_id: submissionId, hub: String(row.hub), client_sale_id: row.client_sale_id,
          customer_name: row.customer_name, cashier_name: row.cashier_name, submitted_by: user.sub, method, amount_kobo: countedKobo, overpaid_kobo: overpaidKobo,
          has_photo: Boolean(photoKey), has_reference: Boolean(reference), resubmission },
      }, { session: this.session() });
    });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  /**
   * Offline mode phase 4: the receipt photo for a transfer/card payment the till took offline. The submission
   * exists (POST /pos/offline-sales made it); this stores the photo on it once. Repeats, and a payment that
   * had no photo, return the checkout unchanged, so the till can delete its copy once this answers.
   */
  private async attachOfflinePhoto(user: PosOutboxActor, id: string, clientId: string, photo?: UploadedPhoto) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Checkout not found');
    const checkout = await this.model('PosCheckout').findById(id);
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (String(checkout.hub) !== user.hubId || checkout.device_id !== user.deviceId) throw new ForbiddenException('This checkout belongs to another location or till');
    const find = (row: any) => (row.payment_review?.submissions || []).find((s: any) => s.client_submission_id === clientId);
    const submission = find(checkout);
    if (!checkout.offline || !submission?.offline) throw new BadRequestException('Only payments taken offline can be sent with the till\'s token');
    if (!submission.photo_pending || submission.photo_key) return this.view(checkout);
    if (!photo) throw new BadRequestException('The receipt photo is missing');
    const photoType = checkReceiptPhoto(photo);
    const key = receiptPhotoKey(String(checkout._id), submission.id, photoType);
    await storeReceiptPhoto(key, photoType, photo.buffer);
    await this.model('PosCheckout').updateOne({ _id: checkout._id, 'payment_review.submissions.client_submission_id': clientId },
      { $set: { 'payment_review.submissions.$.photo_key': key, 'payment_review.submissions.$.photo_type': photoType,
        'payment_review.submissions.$.photo_received_at': new Date(), 'payment_review.updated_at': new Date() },
      $unset: { 'payment_review.submissions.$.photo_pending': '' } });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  private liveAttempts(row: any) {
    return this.model('PosPaymentAttempt').find({ checkout: row._id, status: { $in: ACTIVE } })
      .select('status amount_kobo merchant_reference method createdAt').lean() as Promise<any[]>;
  }

  /**
   * A reviewer cancelled a sale after part of it was paid. Refunds are done in the CRM, so the money already
   * taken (cash, Moniepoint or reviewed) is listed there as "cash to give back", one record per checkout.
   */
  private async giveBack(row: any, parts: PaymentPart[], decision: any) {
    const taken = parts.filter(p => p.status === 'confirmed');
    if (!taken.length) return;
    const now = new Date();
    const records = this.db.db!.collection(CASH_TO_GIVE_BACK);
    // An overpayment still open goes back with the rest, in this one record; one already dealt with stays as it is.
    const overpaid = await records.findOneAndDelete({ checkout: row._id, origin: 'overpaid', status: 'open' }, { session: this.session() });
    const sent = (p: PaymentPart) => p.amount_kobo + (overpaid ? p.overpaid_kobo ?? 0 : 0);
    await records.updateOne({ checkout: row._id, origin: { $ne: 'overpaid' } }, { $setOnInsert: {
      checkout: row._id, origin: 'cancelled', hub: row.hub, client_sale_id: row.client_sale_id, kind: row.kind,
      customer: row.customer, customer_name: row.customer_name, cashier: row.cashier, cashier_name: row.cashier_name,
      total_kobo: row.total_kobo, amount_kobo: taken.reduce((sum, p) => sum + sent(p), 0),
      parts: taken.map(p => ({ method: p.method, channel: p.channel, amount_kobo: sent(p), reference: p.reference ?? null,
        confirmed_at: p.confirmed_at ?? null, confirmed_by_name: p.confirmed_by_name ?? null })),
      cancelled_by: decision.by ?? null, cancelled_by_name: decision.by_name ?? null, reason: decision.reason ?? null,
      status: 'open', created_at: now, updated_at: now,
    } }, { upsert: true, session: this.session() });
  }

  /**
   * A repayment sent for more than the amount being repaid: while the customer still owes on this credit, the
   * extra pays that first, and only what's beyond the debt is overpaid. Done when the money is confirmed (cash at
   * once, a reviewed `submission` on approval), so a rejected payment leaves the repayment as it was.
   */
  private async extraToDebt(row: any, part: PaymentPart, submission?: any) {
    if (row.kind !== 'repayment' || !part.overpaid_kobo) return;
    const credit = await this.model('CreditRecord').findById(row.credit);
    if (!credit || ['Clear', 'Voided'].includes(credit.status)) return;
    const toDebt = Math.min(part.overpaid_kobo, kobo(credit.amount_owed) - row.due_kobo);
    if (toDebt <= 0) return;
    row.due_kobo += toDebt; row.total_kobo += toDebt;
    for (const sent of submission ? [part, submission] : [part]) {
      sent.amount_kobo += toDebt;
      sent.overpaid_kobo -= toDebt;
      if (!sent.overpaid_kobo) delete sent.overpaid_kobo;
    }
  }

  /**
   * The customer overpaid a part: cash the cashier kept, or a transfer or card a reviewer approved
   * (`decision`). See specs/pos-overpayment.md. The sale
   * counts only what was owed; the extra is listed on "money to give back" with origin 'overpaid', where the
   * CRM marks it given back or kept for the customer. One record per checkout, adding up its overpaid parts.
   */
  private async listOverpaid(row: any, part: PaymentPart, decision?: any) {
    if (!part.overpaid_kobo) return;
    const now = new Date();
    await this.db.db!.collection(CASH_TO_GIVE_BACK).updateOne({ checkout: row._id, origin: 'overpaid' }, {
      $setOnInsert: { checkout: row._id, origin: 'overpaid', hub: row.hub, client_sale_id: row.client_sale_id, kind: row.kind,
        customer: row.customer ?? null, customer_name: row.customer_name ?? null, cashier: row.cashier, cashier_name: row.cashier_name,
        total_kobo: row.total_kobo, approved_by: decision?.by ?? null, approved_by_name: decision?.by_name ?? null, status: 'open', created_at: now },
      $inc: { amount_kobo: part.overpaid_kobo },
      $push: { parts: { method: part.method, channel: part.channel, amount_kobo: part.overpaid_kobo, sent_kobo: part.amount_kobo + part.overpaid_kobo,
        reference: part.reference ?? null, confirmed_at: now, confirmed_by_name: decision?.by_name ?? part.confirmed_by_name ?? null } } as any,
      $set: { updated_at: now },
    }, { upsert: true, session: this.session() });
  }

  private session() {
    return (this.db.base as any).transactionAsyncLocalStorage?.getStore()?.session;
  }

  /** Applies decisions reviewers made in the CRM (state 'deciding'); see docs/payment-review.md. */
  private async applyReviewDecisions() {
    // A part can be decided while the cashier is still collecting the rest of a split sale.
    const due = await this.model('PosCheckout').find({ status: { $in: COLLECTING }, 'payment_review.state': 'deciding' }).select('_id').limit(10).lean();
    for (const candidate of due) {
      try {
        await this.atomic(async () => {
          const row = await this.lock(candidate._id);
          const review = row.payment_review, decision = review?.decision;
          if (!COLLECTING.includes(row.status) || review?.state !== 'deciding' || !decision) return;
          const now = new Date();
          const submission = (review.submissions || []).find((s: any) => s.id === decision.submission_id);
          const action = decision.action as keyof typeof DECIDED;
          if (!submission || submission.decision || !DECIDED[action]) {
            review.state = 'waiting'; review.updated_at = now; review.error = 'This decision no longer matched the submission. Decide again.';
            delete review.decision; row.markModified('payment_review'); await row.save();
            return;
          }
          Object.assign(submission, { decision: DECIDED[action], decision_reason: decision.reason || undefined,
            decided_by: decision.by, decided_by_name: decision.by_name, decided_at: now });
          row.markModified('payment_review');
          const till = { kind: 'till' as const, hubId: String(row.hub), tillId: row.device_id };
          const parts = this.ensureParts(row);
          const part = parts.find(p => p.review_submission_id === submission.id);
          if (action === 'approve') {
            if (part) await this.extraToDebt(row, part, submission);
            const reason = `Payment review approved by ${decision.by_name}`;
            row.manual = { actor: decision.by, actualMethod: submission.method, account: 'Payment review',
              reason, externalReference: submission.reference || '',
              amountKobo: submission.amount_kobo, at: now, reviewSubmissionId: submission.id };
            if (part) Object.assign(part, { status: 'confirmed', account: 'Payment review', reason, confirmed_at: now, confirmed_by: decision.by, confirmed_by_name: decision.by_name });
            if (part) await this.listOverpaid(row, part, decision);
            delete review.decision; delete review.error; review.state = 'waiting';
            // Completes the sale once this was the last part; otherwise the rest is still being collected or reviewed.
            await this.settle(row, 'review');
            return;
          }
          delete review.decision; delete review.error; review.updated_at = now;
          if (action === 'reject') {
            // Only this part reopens; the money already taken stays.
            if (part) Object.assign(part, { status: 'rejected', note: decision.reason || undefined });
            review.state = 'waiting';
            const counted = allParts(row, await this.liveAttempts(row));
            this.refreshReviewState(row, partTotals(row.due_kobo, counted).remainingKobo);
            await this.syncOfflineSale(row, counted);
          } else {
            review.state = 'cancelled';
            for (const other of parts) if (other.status === 'under_review') Object.assign(other, { status: 'cancelled', note: 'Sale cancelled by a reviewer' });
            await this.giveBack(row, parts, decision);
            await this.closeUnsentAttempts(row._id);
            if (row.reservation_state === 'held') { await this.pos.releasePayment(row.allocations); row.reservation_state = 'released'; }
            // An offline sale already took its stock: it is voided and the stock counted back in.
            if (row.offline && row.sale_id) await this.pos.cancelOfflineSale(row.sale_id, decision);
            row.status = 'cancelled';
          }
          await row.save();
          await saveLiveNotice(this.db, action === 'reject'
            ? { sourceKey: `payment-review-rejected:${row._id}:${submission.id}`, audience: till, kind: 'payment-review-rejected',
              title: 'Payment rejected', reference: row.client_sale_id, message: decision.reason }
            : { sourceKey: `payment-review-cancelled:${row._id}`, audience: till, kind: 'payment-review-cancelled',
              title: 'Sale cancelled', reference: row.client_sale_id, message: decision.reason });
        });
      } catch (error: any) {
        // A write conflict is tried again on the next tick; anything else goes back to the reviewers with the reason.
        if (error?.code === 112 || error?.errorLabels?.includes?.('TransientTransactionError')) continue;
        await this.model('PosCheckout').updateOne({ _id: candidate._id, 'payment_review.state': 'deciding' }, {
          $set: { 'payment_review.state': 'waiting', 'payment_review.updated_at': new Date(),
            'payment_review.error': safeMessage(error) || 'This decision could not be applied' },
          $unset: { 'payment_review.decision': '' } });
        eventLog('warn', 'payment_review_decision_failed', { checkoutId: String(candidate._id) });
      }
    }
  }

  async cancel(user: PosJwtPayload, id: string) {
    const { staff } = await this.actor(user, await this.row(user, id));
    await this.atomic(async () => {
      const row = await this.lock(id);
      if (row.status === 'cancelled') return;
      if (row.status === 'completed') throw new ConflictException('Completed checkout cannot be cancelled');
      if (row.status === 'payment_review') throw new ConflictException('This payment is with the reviewers. Only a reviewer can cancel the sale.');
      // Split payments: once a part is taken or with the reviewers, the money has to be dealt with first.
      const taken = storedParts(row);
      if (taken.some(p => p.status === 'under_review')) throw new ConflictException('Part of this payment is with the reviewers. Only a reviewer can cancel the sale.');
      if (taken.some(p => p.status === 'confirmed')) throw new ConflictException('Part of this payment is already taken. Collect the rest, or ask a manager to cancel the sale.');
      if (await this.model('PosPaymentAttempt').exists({ checkout: row._id, status: { $in: ['pending', 'unknown', 'review', 'paid'] } })) throw new ConflictException('A payment may still arrive. Check the provider before cancelling.');
      await this.closeUnsentAttempts(row._id);
      if (row.reservation_state === 'held') { await this.pos.releasePayment(row.allocations); row.reservation_state = 'released'; }
      row.transfer_grace_until = undefined;
      row.cancelled_by_name = staff.full_name;
      row.status = 'cancelled'; await row.save();
    });
    return this.view(await this.model('PosCheckout').findById(id));
  }

  private async closeUnsentAttempts(checkout: Types.ObjectId) {
    const queued = await this.model('PosPaymentAttempt').find({ checkout, status: 'queued' }).select('_id terminal_lock');
    for (const attempt of queued) {
      await this.closeUnsentAttempt(attempt, 'Checkout closed before this payment request was sent.');
    }
  }

  private async closeUnsentAttempt(attempt: { _id: Types.ObjectId; terminal_lock?: string }, reason: string) {
    const closed = await this.model('PosPaymentAttempt').updateOne({ _id: attempt._id, status: 'queued' }, {
      $set: { status: 'failed', review_reason: reason },
    });
    if (closed.matchedCount && attempt.terminal_lock) await this.model('PosTerminalLock').deleteOne({ _id: attempt.terminal_lock, attempt: attempt._id });
  }

  async credits(user: PosJwtPayload, customerId: string) {
    await this.actor(user); const customer = await this.customer(user, customerId);
    const rows = await this.model('CreditRecord').find({ customer: customer._id, status: { $in: ['Pending', 'Overdue'] }, amount_owed: { $gt: 0 } }).sort({ due_date: 1 }).lean();
    // Archived credits can't be repaid here. Their total is a warning when the customer buys on credit again.
    const open = rows.filter(r => !r.archived_at);
    return {
      data: open.map(r => ({ id: String(r._id), saleReference: r.sale_reference, amountKobo: kobo(r.amount_owed), dueDate: r.due_date, status: r.status })),
      archivedKobo: rows.reduce((sum, r) => sum + (r.archived_at ? kobo(r.amount_owed) : 0), 0),
    };
  }

  async reviews(user: PosJwtPayload) {
    await this.actor(user); if (user.role !== 'manager') throw new ForbiddenException('Manager access required');
    const rows = await this.model('PosWebhookInbox').find({ hub: user.hubId, state: 'review' }).sort({ received_at: -1 }).limit(100).lean();
    return { data: rows.map(r => ({ id: String(r._id), provider: r.provider, reference: r.evidence?.reference, amountKobo: r.evidence?.amountKobo, reason: r.review_reason, receivedAt: r.received_at })) };
  }

  async processInbox(scheduled?: { _id: Types.ObjectId; lease_until?: Date }, correlationId?: string) {
    const owner = randomUUID();
    const event = await this.model('PosWebhookInbox').findOneAndUpdate({ state: 'pending',
      ...(scheduled ? { _id: scheduled._id, lease_until: scheduled.lease_until ?? null } : {}),
      $or: [{ lease_until: null }, { lease_until: { $lte: new Date() } }] },
      { $set: { lease_owner: owner, lease_until: paymentLease() } }, { returnDocument: 'after' });
    if (!event) return 'empty';
    try {
      const attempt = await this.model('PosPaymentAttempt').findOne({ provider: event.provider, account_key: event.account_key, merchant_reference: event.evidence.reference });
      const reason = attempt ? await this.apply(attempt, event.evidence) : 'No matching payment reference';
      const state = reason ? 'review' : 'done';
      await this.atomic(async () => {
        const result = await this.model('PosWebhookInbox').updateOne({ _id: event._id, ...activeLease(owner) },
          { $set: { state, review_reason: reason || undefined }, $unset: { lease_owner: '', lease_until: '' } });
        if (result.matchedCount && reason && event.hub) await this.notifyReview(event._id, event.hub);
      });
      return state;
    } catch {
      await this.model('PosWebhookInbox').updateOne({ _id: event._id, lease_owner: owner },
        { $set: { lease_until: new Date(Date.now() + 15_000) }, $unset: { lease_owner: '' } });
      return 'deferred';
    }
  }

  async claimTransferReminder(user: PosJwtPayload) {
    if (user.role !== 'manager') throw new ForbiddenException('Manager access required');
    await this.actor(user);
    const row = await this.model('PosCheckout').findOneAndUpdate(
      { hub: user.hubId, transfer_remind_at: { $lte: new Date() } },
      { $unset: { transfer_remind_at: '' } }, { sort: { transfer_remind_at: 1 }, returnDocument: 'after' });
    return { data: row ? { id: String(row._id), reference: row.client_sale_id, customerName: row.customer_name,
      customerId: String(row.customer), creditId: String(row.credit), totalKobo: row.total_kobo } : null };
  }

  async snoozeTransferReminder(user: PosJwtPayload, id: string) {
    if (user.role !== 'manager') throw new ForbiddenException('Manager access required');
    const row = await this.row(user, id);
    if (row.confirmation_source !== 'transfer_expiry') throw new ConflictException('This checkout has no transfer reminder');
    await this.model('PosCheckout').updateOne({ _id: row._id, transfer_remind_at: null },
      { $set: { transfer_remind_at: new Date(Date.now() + TRANSFER_GRACE_MS) } });
    return { ok: true };
  }

  async resolveTransferCredit(user: PosJwtPayload, id: string, input: any) {
    if (user.role !== 'manager') throw new ForbiddenException('Manager access required');
    const checkout = await this.row(user, id);
    return this.atomic(async () => {
      const row = await this.lock(checkout._id);
      if (row.confirmation_source !== 'transfer_expiry' || !row.credit) throw new ConflictException('Checkout is not transfer credit');
      if (input.action === 'void') {
        throw new BadRequestException('Void this sale in the CRM');
      } else if (input.action === 'confirm') {
        if (input.confirmed !== true || !String(input.account || '').trim() || !String(input.externalReference || '').trim()) {
          throw new BadRequestException('Verify the transfer and enter its account and receipt reference');
        }
        const repayment = await this.create(user, {
          clientSaleId: 'transfer-repayment-' + id, creditId: String(row.credit), customerId: String(row.customer),
          amountKobo: row.total_kobo, shiftId: input.shiftId,
        }, true);
        // Transfers are checked in payment review like any other; the credit is reduced once a reviewer approves.
        await this.submitForReview(user, repayment.id, {
          clientSubmissionId: 'transfer-repayment-' + id, method: 'Transfer', amountKobo: row.total_kobo,
          reference: input.externalReference, note: `Account: ${String(input.account).trim()}. Transfer found after the terminal request expired.`,
        });
      } else throw new BadRequestException('Confirm the transfer, or void the sale in the CRM');
      row.transfer_remind_at = undefined;
      await row.save();
      return { ok: true };
    });
  }

  private async convertExpiredTransfers() {
    const due = await this.model('PosCheckout').find({ status: 'awaiting', transfer_grace_until: { $lte: new Date() } })
      .select('_id').sort({ transfer_grace_until: 1 }).limit(10).lean();
    for (const candidate of due) {
      await this.atomic(async () => {
        const row = await this.lock(candidate._id);
        if (row.status !== 'awaiting' || !row.transfer_grace_until || +row.transfer_grace_until > Date.now()) return;
        // A split sale with a part already taken is never turned into credit.
        if (storedParts(row).some(p => ['confirmed', 'under_review'].includes(p.status))) {
          row.transfer_grace_until = undefined; await row.save(); return;
        }
        if (await this.model('PosPaymentAttempt').exists({ checkout: row._id, status: { $in: [...ACTIVE, 'paid'] } })) {
          row.transfer_grace_until = new Date(Date.now() + 15_000);
          await row.save();
          return;
        }
        row.mode = 'full_credit';
        row.due_kobo = 0;
        row.credit_kobo = row.total_kobo;
        // Unpaid transfers remain due the same business day in Lagos.
        const lagosDay = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
        row.due_date = new Date(lagosDay + 'T23:59:59+01:00');
        row.transfer_remind_at = new Date();
        await this.complete(row, undefined, 'transfer_expiry');
      }).catch(error => eventLog('warn', 'expired_transfer_conversion_retry', { code: error?.code === 112 ? 'write_conflict' : 'conversion_error' }));
    }
  }

  /**
   * End of day (docs/payment-review.md "Balances left at the end of the day"): a sale with part of the money taken
   * and the rest never collected is recorded as partial credit, so the customer is shown as owing the balance.
   * Sales made before DAY_END_CREDIT_FROM are never converted. POS_DAY_END_CREDIT_FROM replaces that day, or is `off`.
   * A sale nobody paid anything on is left alone: nothing shows the customer took the goods.
   */
  private async convertUnpaidBalances() {
    const from = process.env.POS_DAY_END_CREDIT_FROM?.trim() || DAY_END_CREDIT_FROM;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return;
    const today = lagosDayStart(Date.now());
    const due = await this.model('PosCheckout').find({ kind: 'sale', status: { $in: COLLECTING }, offline: { $exists: false },
      createdAt: { $gte: new Date(from + 'T00:00:00+01:00'), $lt: today }, 'parts.status': 'confirmed', 'payment_review.state': { $nin: ['waiting', 'deciding'] },
      abandon_request: { $exists: false } }).select('_id').sort({ createdAt: 1 }).limit(50).lean();
    for (const candidate of due) {
      await this.atomic(async () => {
        const row = await this.lock(candidate._id);
        if (!COLLECTING.includes(row.status) || row.abandon_request || ['waiting', 'deciding'].includes(row.payment_review?.state)) return;
        const attempts = await this.model('PosPaymentAttempt').find({ checkout: row._id }).lean();
        // Money may still arrive on the terminal, or has arrived and is being recorded.
        if (attempts.some((a: any) => ACTIVE.includes(a.status))) return;
        if (lastPaymentActivity(row, attempts) >= +today) return;
        const { totals } = await this.parts(row);
        if (totals.paidKobo <= 0 || totals.heldKobo > 0 || totals.remainingKobo <= 0) return;
        row.due_kobo = totals.paidKobo;
        row.credit_kobo = row.total_kobo - totals.paidKobo;
        // A partial-credit sale keeps the date agreed with the customer; otherwise the balance is due today.
        if (row.mode !== 'partial_credit' || !row.due_date) row.due_date = new Date(+today + 86_400_000 - 1000);
        row.mode = 'partial_credit';
        await this.complete(row, undefined, 'day_end');
        eventLog('info', 'day_end_balance_to_credit', { checkoutId: String(row._id), hubId: String(row.hub) });
      }).catch(error => eventLog('warn', 'day_end_balance_retry', { checkoutId: String(candidate._id), code: error?.code === 112 ? 'write_conflict' : 'conversion_error' }));
    }
  }

  async tick() {
    if (this.working) return; this.working = true;
    try {
      await this.convertExpiredTransfers();
      await this.applyReviewDecisions();
      await this.applyAbandonRequests();
      await this.convertUnpaidBalances();
      if (bullmqReconciliationEnabled()) return;
      for (let i = 0; i < 10; i++) {
        if (await this.processInbox() === 'empty') break;
      }
      const attempts = await this.model('PosPaymentAttempt').find({ status: { $in: ACTIVE }, next_check: { $lte: new Date() } }).limit(10);
      for (const attempt of attempts) await this.poll(attempt);
    } finally { this.working = false; }
  }
}
