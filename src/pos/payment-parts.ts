/**
 * Split payments (specs/pos-split-payments.md): one checkout paid in parts, in any order, until the
 * parts add up to the amount due now (`due_kobo`). Pure, so the maths is unit-tested on its own.
 *
 * - Cash parts are confirmed at once (`confirm-received`).
 * - Transfer, card and other parts go to payment review; each submission has its own part.
 * - A Moniepoint part is its payment attempt. While the attempt is live (queued, pending, unknown or
 *   needing reconciliation) its amount is held; once Moniepoint pays, a confirmed part is stored.
 *   A cashier who takes that money another way replaces the live attempt (`superseded_attempts`),
 *   just as "Customer paid another way" did before parts.
 *
 * Checkouts made before split payments have no `parts`. They are read as one part, so nothing is migrated.
 */
export type PartMethod = 'Cash' | 'Transfer' | 'Card' | 'Other';
export type PartChannel = 'manual' | 'moniepoint' | 'review';
export type PartStatus = 'confirmed' | 'pending' | 'under_review' | 'rejected' | 'cancelled';

export type PaymentPart = {
  id: string;
  client_part_id?: string;
  method: PartMethod;
  channel: PartChannel;
  amount_kobo: number;
  status: PartStatus;
  reference?: string;
  attempt_id?: string;
  review_submission_id?: string;
  account?: string;
  reason?: string;
  confirmed_at?: Date;
  confirmed_by?: unknown;
  confirmed_by_name?: string;
  /** Why a part stopped counting (a reviewer cancelled, Moniepoint paid for it instead, …). */
  note?: string;
  /**
   * A transfer or card part only (specs/pos-overpayment.md): what the customer sent beyond what was still
   * to pay. `amount_kobo` is the part that counts towards the sale; the customer sent amount + overpaid.
   */
  overpaid_kobo?: number;
};

/** The live Moniepoint attempts' shape this module needs. */
export type LiveAttempt = { _id: unknown; status: string; amount_kobo?: number; merchant_reference?: string; method?: string; createdAt?: Date };

export const LIVE_ATTEMPT = ['queued', 'pending', 'unknown', 'review'];
export const REVIEW_PART_METHODS: PartMethod[] = ['Transfer', 'Card', 'Other'];

type Submission = { id: string; method?: string; amount_kobo?: number; reference?: string; decision?: string; decided_at?: Date;
  decided_by?: unknown; decided_by_name?: string; submitted_at?: Date; part_id?: string };

type RowLike = {
  status?: string; due_kobo?: number; credit_kobo?: number; parts?: PaymentPart[] | null;
  superseded_attempts?: string[] | null; settled_attempt?: string; manual?: any; receipt?: any;
  payment_review?: { submissions?: Submission[] } | null; confirmed_at?: Date; cashier?: unknown; cashier_name?: string;
};

const asMethod = (value: unknown): PartMethod => (['Cash', 'Transfer', 'Card', 'Other'].includes(String(value)) ? value : 'Other') as PartMethod;

/**
 * The stored parts, or for a checkout from before split payments the one part it was paid with:
 * an open or decided review submission, or (once completed) its single payment.
 */
export function storedParts(row: RowLike): PaymentPart[] {
  if (Array.isArray(row.parts)) return row.parts;
  const parts: PaymentPart[] = [];
  for (const s of row.payment_review?.submissions || []) {
    parts.push({ id: `legacy-${s.id}`, method: asMethod(s.method), channel: 'review', amount_kobo: s.amount_kobo ?? row.due_kobo ?? 0,
      status: s.decision === 'rejected' ? 'rejected' : s.decision === 'cancelled' ? 'cancelled' : s.decision === 'approved' ? 'confirmed' : 'under_review',
      reference: s.reference, review_submission_id: s.id, confirmed_at: s.decision === 'approved' ? s.decided_at : undefined,
      confirmed_by: s.decision === 'approved' ? s.decided_by : undefined, confirmed_by_name: s.decision === 'approved' ? s.decided_by_name : undefined });
  }
  if (row.status === 'completed' && (row.due_kobo ?? 0) > 0 && !parts.some(p => p.status === 'confirmed')) {
    // Settled by Moniepoint or confirmed cash: the receipt names the method.
    const paid = (row.receipt?.payments || []).find((p: any) => p.method !== 'Credit');
    for (const part of parts) if (part.status === 'under_review') { part.status = 'cancelled'; part.note = 'Paid another way'; }
    parts.push({ id: 'legacy-payment', method: asMethod(paid?.method ?? row.manual?.actualMethod ?? 'Cash'),
      channel: row.settled_attempt ? 'moniepoint' : 'manual', amount_kobo: row.due_kobo ?? 0, status: 'confirmed',
      reference: paid?.reference, attempt_id: row.settled_attempt, account: row.manual?.account, confirmed_at: row.confirmed_at,
      confirmed_by: row.manual?.actor ?? row.cashier, confirmed_by_name: row.settled_attempt ? 'Moniepoint' : row.cashier_name });
  }
  return parts;
}

/** Parts plus a pending part for each live Moniepoint attempt that hasn't been replaced. */
export function allParts(row: RowLike, attempts: LiveAttempt[] = []): PaymentPart[] {
  const parts = storedParts(row);
  const superseded = new Set(row.superseded_attempts || []);
  const settled = new Set(parts.map(p => p.attempt_id).filter(Boolean));
  const live = attempts.filter(a => LIVE_ATTEMPT.includes(a.status) && !superseded.has(String(a._id)) && !settled.has(String(a._id)));
  return [...parts, ...live.map(a => ({ id: `attempt-${String(a._id)}`, method: (a.method === 'card' ? 'Card' : 'Transfer') as PartMethod,
    channel: 'moniepoint' as const, amount_kobo: a.amount_kobo ?? 0, status: 'pending' as const, reference: a.merchant_reference, attempt_id: String(a._id) }))];
}

export type PartTotals = { paidKobo: number; heldKobo: number; remainingKobo: number;
  /** Held by live Moniepoint attempts: what a cash or review part may take over. */
  replaceableKobo: number };

export function partTotals(dueKobo: number, parts: PaymentPart[]): PartTotals {
  let paid = 0, held = 0, replaceable = 0;
  for (const part of parts) {
    if (part.status === 'confirmed') paid += part.amount_kobo;
    else if (part.status === 'under_review') held += part.amount_kobo;
    else if (part.status === 'pending') { held += part.amount_kobo; if (part.channel === 'moniepoint') replaceable += part.amount_kobo; }
  }
  return { paidKobo: paid, heldKobo: held, remainingKobo: Math.max(0, dueKobo - paid - held), replaceableKobo: replaceable };
}

/**
 * Whether a new part of `amount` fits. It must be more than zero and no more than what's still to pay.
 * A cash or review part may also take over live Moniepoint attempts (the customer paid another way);
 * `replace` lists the attempts it takes over, newest first, only as many as it needs.
 */
export function fitPart(dueKobo: number, parts: PaymentPart[], amount: number, canReplace: boolean):
  { ok: true; replace: string[] } | { ok: false; reason: string } {
  if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: 'Enter an amount greater than zero' };
  const totals = partTotals(dueKobo, parts);
  if (amount <= totals.remainingKobo) return { ok: true, replace: [] };
  if (!canReplace || amount > totals.remainingKobo + totals.replaceableKobo) {
    return { ok: false, reason: totals.remainingKobo > 0 ? `The amount is more than the ${naira(totals.remainingKobo)} still to pay` : 'Nothing is left to pay on this sale' };
  }
  const live = parts.filter(p => p.status === 'pending' && p.channel === 'moniepoint').reverse();
  const replace: string[] = [];
  let room = totals.remainingKobo;
  for (const part of live) {
    if (room >= amount) break;
    replace.push(part.attempt_id!); room += part.amount_kobo;
  }
  return { ok: true, replace };
}

/** The most a transfer or card part may be over what's still to pay (₦1,000, agreed 2026-12-19). */
export const OVERPAY_CAP_KOBO = 100_000;

/**
 * Whether a transfer or card part sent for review fits (specs/pos-overpayment.md). Customers often send a
 * round figure a little over what they owe: up to OVERPAY_CAP_KOBO more is accepted. Only what's still to pay
 * (after taking over every live Moniepoint request) counts towards the sale; the rest is `overpaidKobo`.
 * Cash gives change instead, and Moniepoint charges the exact amount, so they keep `fitPart`.
 */
export function fitReviewPart(dueKobo: number, parts: PaymentPart[], amount: number):
  { ok: true; replace: string[]; countedKobo: number; overpaidKobo: number } | { ok: false; reason: string } {
  const fit = fitPart(dueKobo, parts, amount, true);
  if (fit.ok) return { ...fit, countedKobo: amount, overpaidKobo: 0 };
  if (!Number.isSafeInteger(amount) || amount <= 0) return fit;
  const totals = partTotals(dueKobo, parts);
  const room = totals.remainingKobo + totals.replaceableKobo;
  if (room <= 0) return fit;
  if (amount - room > OVERPAY_CAP_KOBO) {
    return { ok: false, reason: `That's more than ${naira(OVERPAY_CAP_KOBO)} over the ${naira(room)} still to pay. Check the amount.` };
  }
  const whole = fitPart(dueKobo, parts, room, true);
  return whole.ok ? { ok: true, replace: whole.replace, countedKobo: room, overpaidKobo: amount - room } : whole;
}

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The CRM's names for payment methods (a card is "POS"). */
export function saleMethod(method: string | undefined) {
  if (method === 'Transfer') return 'Transfer';
  if (method === 'Card' || method === 'POS') return 'POS';
  if (method === 'Other') return 'Other';
  if (method === 'Credit') return undefined;
  return 'Cash';
}

/** A sale's payment_type: its one method, or 'Mixed' when the money came more than one way. */
export function salePaymentType(payments: Array<{ method?: string }>) {
  const methods = new Set(payments.map(p => saleMethod(p.method)).filter(Boolean));
  if (methods.size > 1) return 'Mixed';
  return methods.values().next().value ?? (payments.length ? undefined : 'Cash');
}

/** Receipt and sale payments: the parts that count (confirmed, or under review on a provisional receipt), then any credit. */
export function receiptPayments(parts: PaymentPart[], creditKobo: number) {
  const payments: Array<{ method: string; amount: number; reference?: string; status?: 'under_review'; overpaid?: number; partId?: string }> = parts
    .filter(p => p.status === 'confirmed' || p.status === 'under_review')
    .map(p => ({ method: p.method, amount: p.amount_kobo, ...(p.reference ? { reference: p.reference } : {}),
      ...(p.status === 'under_review' ? { status: 'under_review' as const } : {}),
      ...(p.overpaid_kobo ? { overpaid: p.overpaid_kobo } : {}), partId: p.id }));
  if (creditKobo > 0) payments.push({ method: 'Credit', amount: creditKobo });
  return payments;
}

/** The checkout view's parts. */
export function partsView(parts: PaymentPart[]) {
  return parts.map(p => ({ id: p.id, clientPartId: p.client_part_id ?? null, method: p.method, channel: p.channel, amountKobo: p.amount_kobo,
    status: p.status, reference: p.reference ?? null, attemptId: p.attempt_id ?? null, reviewSubmissionId: p.review_submission_id ?? null,
    confirmedAt: p.confirmed_at ?? null, confirmedByName: p.confirmed_by_name ?? null, note: p.note ?? null,
    overpaidKobo: p.overpaid_kobo ?? 0 }));
}
