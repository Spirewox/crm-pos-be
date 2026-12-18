import { Schema } from 'mongoose';

export const PosShiftSchema = new Schema(
  {
    client_shift_id: { type: String, required: true, unique: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    device_id: String,
    cashier: { type: Schema.Types.ObjectId, ref: 'User' },
    cashier_name: String,
    opened_at: Date,
    closed_at: Date,
    opening_float: Number,
    counted_cash: Number,
    expected_cash: Number,
    variance: Number,
    status: { type: String, enum: ['open', 'closed'], default: 'open' },
    note: String,
  },
  { collection: 'pos_shifts', timestamps: true },
);

export const PosAssistSchema = new Schema(
  {
    client_assist_id: { type: String, required: true, unique: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    device_id: String,
    shift_id: String,
    cashier: { type: Schema.Types.ObjectId, ref: 'User' },
    cashier_name: String,
    type: String,
    urgent: { type: Boolean, default: false },
    note: String,
    context: Schema.Types.Mixed,
    status: { type: String, default: 'open' },
    claimed_by: String,
    claimed_at: Date,
    resolved_by: String,
    resolved_at: Date,
    resolution: String,
    action: Schema.Types.Mixed,
  },
  { collection: 'pos_assists', timestamps: true },
);

export const PosStockCountSchema = new Schema(
  {
    day: { type: String, required: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    device_id: String,
    counts: { type: Schema.Types.Mixed, default: {} },
    counted_by: String,
    // The staff member who counted (counted_by is their name as the till showed it).
    counted_by_user: { type: Schema.Types.ObjectId, ref: 'User' },
    counted_at: Date,
    variances: { type: Schema.Types.Mixed, default: {} },
    expected_product_count: Number,
  },
  { collection: 'pos_stock_counts', timestamps: true },
);

PosStockCountSchema.index({ hub: 1, day: 1, device_id: 1 }, { unique: true });

export const PosDeviceSchema = new Schema(
  {
    device_id: { type: String, required: true, unique: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    label: String,
    last_seen: Date,
    bound_at: Date,
    credential_id: String,
    public_key: String,
    sign_count: { type: Number, default: 0 },
    transports: { type: [String], default: undefined },
    revoked: { type: Boolean, default: false },
    credential_device_type: String,
    credential_backed_up: Boolean,
    // 'device-key' (Android app, see pos/device-key.ts) or 'passkey'; unset on older passkey rows.
    key_type: String,
    // Web tills: the WebCrypto P-256 key that signs device sync tokens (device-key.ts format).
    // App tills sign sync with their device key (public_key) instead.
    sync_public_key: String,
    // Set when a till with an old local id registered again and was given a new id.
    replaced_by: String,
    // Offline mode phase 2: staff id -> their last online PIN sign-in on this till.
    // POST /pos/auth/device-session only upgrades people who signed in here recently.
    staff_sign_ins: { type: Map, of: Date, default: undefined },
  },
  { collection: 'pos_devices', timestamps: true },
);

export const PosEnrollmentCodeSchema = new Schema(
  {
    code_hash: { type: String, required: true, unique: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    label: String,
    expires_at: { type: Date, required: true },
    used_at: Date,
    created_by: String,
  },
  { collection: 'pos_enrollment_codes', timestamps: true },
);

export const PosWebauthnChallengeSchema = new Schema(
  {
    device_id: { type: String, required: true, index: true },
    kind: { type: String, enum: ['registration', 'authentication', 'sync'], required: true },
    challenge: { type: String, required: true },
    expires_at: { type: Date, required: true },
    // Registration only: the old local id this registration replaces (see registrationOptions).
    replaces: String,
  },
  { collection: 'pos_webauthn_challenges', timestamps: true },
);

PosWebauthnChallengeSchema.index({ device_id: 1, kind: 1 }, { unique: true });

export const PosTransferSchema = new Schema(
  {
    client_sale_id: { type: String, required: true, unique: true },
    checkout_id: { type: String, index: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true, index: true },
    device_id: { type: String, index: true },
    cashier: { type: Schema.Types.ObjectId, ref: 'User' },
    cashier_name: String,
    status: { type: String, enum: ['initializing', 'awaiting', 'paid', 'cancelled', 'expired', 'review'], default: 'awaiting', index: true },
    provider: { type: String, enum: ['bachs', 'squad'], default: 'bachs' },
    fee_kobo: Number,
    reservation_state: { type: String, enum: ['held', 'consumed', 'released', 'needs_review'] },
    allocations: Schema.Types.Mixed,
    priced_snapshot: Schema.Types.Mixed,
    confirmation_source: String,
    confirmed_by: { type: Schema.Types.ObjectId, ref: 'User' },
    confirmed_at: Date,
    confirmed_amount_kobo: Number,
    reconciliation_reason: String,
    reconciliation_events: { type: [Schema.Types.Mixed], default: [] },
    cart_total_kobo: { type: Number, required: true },
    payable_kobo: { type: Number, required: true },
    currency: { type: String, default: 'NGN' },
    bank_name: String,
    account_name: String,
    account_number: String,
    expires_at: Date,
    sale_payload: Schema.Types.Mixed,
    event_ids: { type: [String], default: [] },
    paid_at: Date,
  },
  { collection: 'pos_transfers', timestamps: true },
);

export const PosTillSequenceSchema = new Schema(
  { _id: { type: Schema.Types.ObjectId, ref: 'Hub' }, value: Number },
  { collection: 'pos_till_sequences', versionKey: false },
);
