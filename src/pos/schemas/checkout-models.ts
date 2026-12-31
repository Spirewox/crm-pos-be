import { Schema } from 'mongoose';

export const PosCheckoutSchema = new Schema({
  client_sale_id: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['sale', 'repayment'], default: 'sale' },
  hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true }, device_id: { type: String, required: true },
  cashier: { type: Schema.Types.ObjectId, ref: 'User', required: true }, cashier_name: String,
  // An offline sale (offline mode phase 4) may be for a walk-in customer.
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required(this: any) { return !this.offline; } }, customer_name: String,
  credit: { type: Schema.Types.ObjectId, ref: 'CreditRecord' }, sale_id: { type: Schema.Types.ObjectId, ref: 'Sale' },
  status: { type: String, enum: ['awaiting', 'completed', 'cancelled', 'review', 'payment_review'], default: 'awaiting' },
  mode: { type: String, enum: ['full_payment', 'partial_credit', 'full_credit'], required: true },
  total_kobo: Number, due_kobo: Number, credit_kobo: Number, due_date: Date,
  reservation_state: { type: String, enum: ['held', 'consumed', 'released', 'none'] },
  snapshot: Schema.Types.Mixed, allocations: Schema.Types.Mixed, sale_payload: Schema.Types.Mixed,
  settled_attempt: String, receipt: Schema.Types.Mixed, confirmed_at: Date, confirmation_source: String,
  manual: Schema.Types.Mixed, review_reason: String,
  // Card/transfer payments sent for review in the CRM; see docs/payment-review.md.
  payment_review: Schema.Types.Mixed,
  // Split payments (src/pos/payment-parts.ts): cash, reviewed and Moniepoint-paid parts. Unset on older checkouts.
  parts: { type: [Schema.Types.Mixed], default: undefined },
  // Live Moniepoint attempts the cashier took the money for another way; they no longer hold any amount.
  superseded_attempts: { type: [String], default: undefined },
  // Unfinished checkouts: a CRM reviewer asks the worker to cancel one (docs/payment-review.md), and who cancelled it.
  abandon_request: Schema.Types.Mixed,
  abandon_error: String,
  abandoned: Schema.Types.Mixed,
  /** Who cancelled a checkout from the till before any money was taken. */
  cancelled_by_name: String,
  transfer_grace_until: Date, transfer_remind_at: Date,
  /**
   * Offline mode phase 4: a sale the till made offline and paid partly or wholly by transfer/card. The sale
   * already exists (sale_id) and its stock is gone, so nothing is held. { recorded_at, synced_at }.
   */
  offline: Schema.Types.Mixed,
}, { collection: 'pos_checkouts', timestamps: true });
PosCheckoutSchema.index({ hub: 1, cashier: 1, createdAt: -1 });
PosCheckoutSchema.index({ transfer_grace_until: 1 }, { sparse: true });
PosCheckoutSchema.index({ hub: 1, transfer_remind_at: 1 });
// Tills catch up on payments completed while they were offline (GET /pos/checkouts?completedSince=).
PosCheckoutSchema.index({ hub: 1, status: 1, confirmed_at: 1 });
// Payment reviews: the worker finds decisions to apply; tills and the CRM list open reviews.
PosCheckoutSchema.index({ 'payment_review.state': 1, hub: 1 }, { sparse: true });
// The CRM's payment review list: by location and state, oldest first.
PosCheckoutSchema.index({ hub: 1, 'payment_review.state': 1, 'payment_review.opened_at': 1 }, { sparse: true });

export const PosPaymentAttemptSchema = new Schema({
  checkout: { type: Schema.Types.ObjectId, ref: 'PosCheckout', required: true, index: true },
  client_attempt_id: { type: String, required: true }, merchant_reference: { type: String, required: true, unique: true },
  provider: { type: String, enum: ['moniepoint', 'squad'], required: true }, method: String,
  account_key: String, account_snapshot: Schema.Types.Mixed, terminal_serial: String, terminal_lock: String,
  dispatch_actor: Schema.Types.ObjectId, dispatch_role: String, dispatch_device: String,
  status: { type: String, enum: ['queued', 'pending', 'unknown', 'paid', 'failed', 'review'], default: 'queued' },
  amount_kobo: Number, payable_kobo: Number, fee_kobo: Number, instructions: Schema.Types.Mixed,
  provider_reference: String,
  provider_paid_at: Date,
  review_reason: String, failures: { type: Number, default: 0 }, next_check: Date,
  lease_owner: String, lease_until: Date,
}, { collection: 'pos_payment_attempts', timestamps: true });
PosPaymentAttemptSchema.index({ checkout: 1, client_attempt_id: 1 }, { unique: true });
PosPaymentAttemptSchema.index({ status: 1, next_check: 1 });

export const PosTerminalLockSchema = new Schema({
  _id: String, attempt: { type: Schema.Types.ObjectId, ref: 'PosPaymentAttempt', required: true },
}, { collection: 'pos_terminal_locks', timestamps: true });

export const PosWebhookInboxSchema = new Schema({
  provider: String, account_key: String, event_id: String, evidence: Schema.Types.Mixed, correlation_id: String,
  state: { type: String, enum: ['pending', 'done', 'review'], default: 'pending' },
  hub: { type: Schema.Types.ObjectId, ref: 'Hub' }, review_reason: String,
  lease_owner: String, lease_until: Date, received_at: { type: Date, default: Date.now },
}, { collection: 'pos_webhook_inbox', timestamps: true });
PosWebhookInboxSchema.index({ provider: 1, account_key: 1, event_id: 1 }, { unique: true });
PosWebhookInboxSchema.index({ state: 1, lease_until: 1 });
PosWebhookInboxSchema.index({ hub: 1, state: 1, received_at: -1 });

export const PosProviderTransactionSchema = new Schema({
  provider: String, account_key: String, transaction_reference: String,
  checkout: { type: Schema.Types.ObjectId, ref: 'PosCheckout' }, merchant_reference: String, amount_kobo: Number,
}, { collection: 'pos_provider_transactions', timestamps: true });
PosProviderTransactionSchema.index({ provider: 1, account_key: 1, transaction_reference: 1 }, { unique: true });

// Mirrors CRM's shared collection. Money is converted from kobo at this boundary.
export const CreditRecordSchema = new Schema({
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true }, customer_name: String,
  sale: { type: Schema.Types.ObjectId, ref: 'Sale', required: true, unique: true }, sale_reference: String,
  amount_owed: Number, original_amount: Number, date_issued: Date, due_date: Date, last_payment_date: Date,
  status: String, payment_terms: String, payments: { type: [Schema.Types.Mixed], default: [] },
  repayment_timelines: { type: [Number], default: [] }, due_date_extensions: { type: [Schema.Types.Mixed], default: [] },
  extension_count: { type: Number, default: 0 }, flagged: { type: Boolean, default: false },
  // Set by the CRM: still owed, but out of the figures and closed to payments until restored.
  archived_at: { type: Date, default: null },
}, { collection: 'creditrecords', timestamps: true });
