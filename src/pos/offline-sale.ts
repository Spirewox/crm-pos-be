import { roundKobo } from './money';

/**
 * Offline cash sales (offline mode phase 3, specs/pos-offline-phase-3-offline-cash-sales.md):
 * the checks the server runs on a sale a till made with the network down. None of them refuses
 * the sale: real cash was taken. Each problem becomes a check on one review of the sale in the
 * CRM's sale-flag review (credit_reviews, kind 'sale').
 */

/** How long after someone's last online sign-in on a till their offline sign-in still counts (the till's rule). */
export const OFFLINE_SIGN_IN_MS = 3 * 24 * 60 * 60 * 1000;
/** The largest discount a till may give, as % of a line or of the cart after line discounts (pos.service). */
export const OFFLINE_MAX_DISCOUNT_PCT = 50;

export const OFFLINE_FLAG_REASONS = [
  'offline_stock_shortfall',
  'offline_price_difference',
  'offline_cashier',
  'offline_approval',
  'offline_customer',
] as const;
export type OfflineFlagReason = (typeof OFFLINE_FLAG_REASONS)[number];

export const OFFLINE_FLAG_LABEL: Record<OfflineFlagReason, string> = {
  offline_stock_shortfall: 'Offline sale: stock shortfall',
  offline_price_difference: 'Offline sale: price difference',
  offline_cashier: 'Offline sale: cashier',
  offline_approval: 'Offline sale: discount approval',
  offline_customer: 'Offline sale: customer',
};

/** One row the CRM shows: what the till had next to what the server has. */
export type OfflineCheckItem = { label: string; till: string; server: string };
export type OfflineCheck = { reason: OfflineFlagReason; summary: string; items: OfflineCheckItem[] };

export const naira = (kobo: number) => `₦${(Math.round(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qty = (n: number) => String(Math.round(n * 1000) / 1000);
const days = (ms: number) => Math.round((ms / 86_400_000) * 10) / 10;

/** Line prices more than 1 kobo off the server's price at the time the sale was recorded. */
export function priceCheck(lines: Array<{ name: string; saleUnit: string; tillUnitPriceKobo: number; serverUnitPriceKobo: number }>): OfflineCheck | null {
  const off = lines.filter((line) => Math.abs(line.tillUnitPriceKobo - line.serverUnitPriceKobo) > 1);
  if (!off.length) return null;
  return {
    reason: 'offline_price_difference',
    summary: `${off.length} line${off.length === 1 ? '' : 's'} sold at a price different from the server's.`,
    items: off.map((line) => ({ label: `${line.name} (per ${line.saleUnit})`, till: naira(line.tillUnitPriceKobo), server: naira(line.serverUnitPriceKobo) })),
  };
}

/** The sale's total against its lines, worked out the way the till and /pos/sales/quote do. */
export function totalCheck(input: { claimedTotalKobo: number; computedTotalKobo: number }): OfflineCheck | null {
  if (Math.abs(input.claimedTotalKobo - input.computedTotalKobo) <= 1) return null;
  return {
    reason: 'offline_price_difference',
    summary: 'The sale total does not add up from its lines.',
    items: [{ label: 'Sale total', till: naira(input.claimedTotalKobo), server: naira(input.computedTotalKobo) }],
  };
}

/** The cashier: deactivated, moved, or signed in offline more than 3 days after their last online sign-in. */
export function cashierCheck(input: {
  name: string;
  active: boolean;
  atOutlet: boolean;
  /** How they were signed in when they made the sale. */
  signInMode?: 'online' | 'offline';
  /** Their last online PIN sign-in on this till, as the server recorded it. */
  lastOnlineSignIn?: Date | null;
  recordedAt: Date;
}): OfflineCheck | null {
  const items: OfflineCheckItem[] = [];
  if (!input.active) items.push({ label: `${input.name} account`, till: 'Active', server: 'Deactivated' });
  if (!input.atOutlet) items.push({ label: `${input.name} outlet`, till: 'This outlet', server: 'Not assigned to this outlet' });
  if (input.signInMode === 'offline') {
    const last = input.lastOnlineSignIn ? +input.lastOnlineSignIn : NaN;
    if (!Number.isFinite(last)) items.push({ label: 'Offline sign-in', till: 'Signed in offline', server: 'No online sign-in on this till' });
    else if (+input.recordedAt - last > OFFLINE_SIGN_IN_MS) {
      items.push({ label: 'Offline sign-in', till: 'Signed in offline', server: `Last online sign-in ${days(+input.recordedAt - last)} days before the sale` });
    }
  }
  if (!items.length) return null;
  return { reason: 'offline_cashier', summary: `Check who made this sale: ${items.map((item) => item.server.toLowerCase()).join('; ')}.`, items };
}

/** A discount: within the maximum, and approved offline by someone who still may approve discounts. */
export function approvalCheck(input: {
  lineDiscounts: Array<{ name: string; grossKobo: number; discountKobo: number }>;
  orderDiscountKobo: number;
  afterLinesKobo: number;
  approval?: { approverId?: string; discountKobo?: number } | null;
  approver?: { name: string; active: boolean; atOutlet: boolean; canApprove: boolean } | null;
}): OfflineCheck | null {
  const items: OfflineCheckItem[] = [];
  for (const line of input.lineDiscounts) {
    if (line.discountKobo > Math.round(line.grossKobo * OFFLINE_MAX_DISCOUNT_PCT / 100)) {
      items.push({ label: `${line.name} discount`, till: naira(line.discountKobo), server: `At most ${OFFLINE_MAX_DISCOUNT_PCT}% (${naira(Math.round(line.grossKobo * OFFLINE_MAX_DISCOUNT_PCT / 100))})` });
    }
  }
  if (input.orderDiscountKobo > Math.round(input.afterLinesKobo * OFFLINE_MAX_DISCOUNT_PCT / 100)) {
    items.push({ label: 'Cart discount', till: naira(input.orderDiscountKobo), server: `At most ${OFFLINE_MAX_DISCOUNT_PCT}% (${naira(Math.round(input.afterLinesKobo * OFFLINE_MAX_DISCOUNT_PCT / 100))})` });
  }
  if (input.approval) {
    const who = input.approver;
    if (!who) items.push({ label: 'Approver', till: 'Approved offline', server: 'Unknown staff member' });
    else {
      if (!who.active) items.push({ label: `${who.name} account`, till: 'Approved offline', server: 'Deactivated' });
      if (!who.atOutlet) items.push({ label: `${who.name} outlet`, till: 'Approved offline', server: 'Not assigned to this outlet' });
      if (!who.canApprove) items.push({ label: `${who.name} permission`, till: 'Approved offline', server: 'Cannot approve discounts' });
    }
    const total = input.lineDiscounts.reduce((sum, line) => sum + line.discountKobo, 0) + input.orderDiscountKobo;
    if (typeof input.approval.discountKobo === 'number' && input.approval.discountKobo !== total) {
      items.push({ label: 'Approved discount', till: naira(input.approval.discountKobo), server: `Sale discount ${naira(total)}` });
    }
  }
  if (!items.length) return null;
  return { reason: 'offline_approval', summary: 'The discount on this offline sale needs a second look.', items };
}

export function shortfallCheck(rows: Array<{ name: string; quantity: number; unit: string }>): OfflineCheck | null {
  const short = rows.filter((row) => row.quantity > 1e-9);
  if (!short.length) return null;
  return {
    reason: 'offline_stock_shortfall',
    summary: 'This offline sale took more stock than the batches had. Correct the outlet\'s stock.',
    items: short.map((row) => ({ label: row.name, till: `Sold ${qty(row.quantity)} ${row.unit} more`, server: 'No batch balance left' })),
  };
}

export function customerCheck(input: { name: string; phone?: string; problem: string }): OfflineCheck {
  return {
    reason: 'offline_customer',
    summary: `The customer added offline could not be saved, so the sale is recorded as walk-in. ${input.problem}`,
    items: [{ label: 'Customer', till: input.phone ? `${input.name} (${input.phone})` : input.name, server: input.problem }],
  };
}

/**
 * Totals worked out the way /pos/sales/quote does (pos.service priceCart), from the till's own
 * line prices and discounts: VAT 7.5% included in the price.
 */
export function offlineTotals(lines: Array<{ unitPriceKobo: number; qty: number; discountKobo: number }>, orderDiscountKobo: number, taxRatePct: number, taxInclusive: boolean) {
  const subtotal = lines.reduce((sum, line) => sum + line.unitPriceKobo * line.qty, 0);
  const lineDiscount = lines.reduce((sum, line) => sum + line.discountKobo, 0);
  const afterLines = subtotal - lineDiscount;
  const net = afterLines - orderDiscountKobo;
  const rate = taxRatePct / 100;
  const tax = rate > 0 && taxInclusive ? Math.round(net - net / (1 + rate)) : Math.round(net * rate);
  const total = taxInclusive || rate <= 0 ? net : net + tax;
  // The total is rounded once at the end, as the till adds it up offline (crm-pos-mobile lib/offline-sale.ts),
  // so the two agree; the subtotal is rounded to whole kobo for display.
  return { subtotal: roundKobo(subtotal), discount: lineDiscount + orderDiscountKobo, afterLines, tax, total: roundKobo(total) };
}

/**
 * Offline mode phase 4 (specs/pos-offline-phase-4-offline-transfer-card.md): how an offline sale was paid.
 * Cash, plus transfer or card payments with a reference and/or a receipt photo. Each transfer/card payment
 * becomes a split-payment part under review for its own amount; the cash is a confirmed part for the rest.
 */
export const OFFLINE_REVIEW_METHODS = ['Transfer', 'Card'] as const;
export type OfflineReviewPayment = {
  method: (typeof OFFLINE_REVIEW_METHODS)[number];
  amountKobo: number;
  reference?: string;
  clientSubmissionId: string;
  /** The till took a receipt photo; it follows on POST /pos/checkouts/:id/payment-review. */
  hasPhoto: boolean;
};
export type OfflinePayments = { cashKobo: number; reviews: OfflineReviewPayment[] };

/**
 * Reads the till's `payments` for a sale of `totalKobo`. Refuses (returns a message) what the till could
 * never have taken offline: credit, Moniepoint, a transfer/card with neither reference nor photo, or
 * transfer/card payments over the total. Cash makes up whatever transfer/card didn't cover.
 */
export function offlinePayments(raw: unknown, totalKobo: number): OfflinePayments | { error: string } {
  const list = Array.isArray(raw) ? raw : [];
  const reviews: OfflineReviewPayment[] = [];
  const seen = new Set<string>();
  for (const p of list as any[]) {
    const method = String(p?.method ?? '');
    if (method === 'Cash') continue;
    if (!(OFFLINE_REVIEW_METHODS as readonly string[]).includes(method)) return { error: 'Offline sales take cash, transfer or card only' };
    const amountKobo = Number(p.amount ?? p.amountKobo);
    if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) return { error: 'Each transfer or card payment needs an amount in kobo' };
    const reference = String(p.reference ?? '').trim().slice(0, 120) || undefined;
    const hasPhoto = p.hasPhoto === true || typeof p.photoRef === 'string' && p.photoRef.length > 0;
    if (!reference && !hasPhoto) return { error: 'Each transfer or card payment needs a reference or a receipt photo' };
    const clientSubmissionId = String(p.clientSubmissionId ?? '').trim().slice(0, 150);
    if (!clientSubmissionId) return { error: 'Each transfer or card payment needs a clientSubmissionId' };
    if (seen.has(clientSubmissionId)) return { error: 'Two payments share a clientSubmissionId' };
    seen.add(clientSubmissionId);
    reviews.push({ method: method as OfflineReviewPayment['method'], amountKobo, ...(reference ? { reference } : {}), clientSubmissionId, hasPhoto });
  }
  const reviewKobo = reviews.reduce((sum, r) => sum + r.amountKobo, 0);
  if (reviewKobo > totalKobo) return { error: 'Transfer and card payments come to more than the sale total' };
  return { cashKobo: totalKobo - reviewKobo, reviews };
}
