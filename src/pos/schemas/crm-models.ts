import { productInventoryGuard, stockLogInventoryGuard } from '../inventory-guard';
import { Schema } from 'mongoose';
import { registerEngagementSaleEvents } from '../../events/engagement-sale-events';

export const UserSchema = new Schema(
  {
    full_name: String,
    email: String,
    username: String,
    phone: String,
    role: { type: Schema.Types.ObjectId, ref: 'Role' },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub' },
    is_active: { type: Boolean, default: true },
    password: String,
    pin_hash: String,
    auth_version: { type: Number, default: 0 },
  },
  { collection: 'users', timestamps: true },
);

export const RoleSchema = new Schema(
  {
    name: String,
    label: String,
  },
  { collection: 'roles' },
);

export const HubSchema = new Schema(
  {
    hub_name: String,
    pos_manual_payment_confirmation: { type: Boolean, default: false },
    // Offline mode phase 2: tills here let people who signed in online sign in offline (offlineSignIn).
    pos_offline_sign_in: { type: Boolean, default: true },
    // Offline mode phase 3: tills here may sell for cash with the network down (offlineSales).
    pos_offline_sales: { type: Boolean, default: true },
    hub_address: String,
    hub_phone: String,
    hub_manager: { type: Schema.Types.ObjectId, ref: 'User' },
    manager_name: String,
    code: String,
    is_active: Boolean,
    location_type: String,
    ownership_type: String,
    parent_hub: { type: Schema.Types.ObjectId, ref: 'Hub' },
  },
  { collection: 'hubs', timestamps: true },
);

export const ProductSchema = new Schema(
  {
    sku: String,
    name: String,
    category: String,
    unit_of_measure: String,
    current_stock: Number,
    base_selling_price: Number,
    image_url: String,
    carton_price: Number,
    carton_weight: Number,
    avg_unit_cost: Number,
    hub: { type: Schema.Types.ObjectId, ref: 'Hub' },
    is_active: Boolean,
  },
  { collection: 'products', timestamps: true },
);

const SaleItemSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product' },
    product_name: String,
    quantity: Number,
    unit: String,
    sale_unit: String,
    stock_quantity: Number,
    sale_weight_kg: Number,
    category: String,
    batch_number: String,
    unit_cost: Number,
    unit_price: Number,
  },
  { _id: false },
);

export const SaleSchema = new Schema(
  {
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    customer_name: { type: String, required: true },
    amount: { type: Number, required: true },
    profit_margin: { type: Number, default: 0 },
    profit_amount: { type: Number, default: 0 },
    date: { type: Date, required: true },
    agent: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    agent_name: { type: String, required: true },
    hub: { type: Schema.Types.ObjectId, ref: 'Hub', required: true },
    status: { type: String, default: 'Paid' },
    item: { type: SaleItemSchema, default: null },
    items: [SaleItemSchema],
    payment_terms: String,
    notes: String,
    channel: { type: String, default: 'POS' },
    delivery_status: { type: String, default: 'N/A' },
    // One method, or 'Mixed' when a till sale was paid in parts by more than one method (split payments).
    payment_type: String,
    /** Each part of a till payment (split payments). Amounts in naira; methods in the CRM's names (a card is POS). */
    payments: {
      type: [new Schema({ method: String, amount: Number, reference: String, channel: String,
        confirmed_by: Schema.Types.ObjectId, confirmed_by_name: String, at: Date,
        // Offline mode phase 4: a transfer/card part of an offline sale still with the reviewers.
        status: String }, { _id: false })],
      default: undefined,
    },
    payment_mode: { type: String, default: 'Full Payment' },
    amount_paid: { type: Number, default: 0 },
    due_date: Date,
    credit_record: { type: Schema.Types.ObjectId, ref: 'CreditRecord', default: null },
    source: { type: String, default: 'pos' },
    client_sale_id: { type: String, sparse: true, unique: true },
    device_id: { type: String, index: true },
    reversal_of: String,
    reversal_kind: String,
      credit_balance_kobo: Number,
    // Offline mode phase 3 (POST /pos/offline-sales): a cash sale made with the network down.
    // `date` is when the till made it (recorded_at); synced_at is when the server got it.
    offline: Boolean,
    recorded_at: Date,
    synced_at: Date,
    /** Stock the sale took beyond the batches' saved balances, per product (flagged for a manager). */
    offline_shortfall: {
      type: [new Schema({ product: { type: Schema.Types.ObjectId, ref: 'Product' }, product_name: String, quantity: Number }, { _id: false })],
      default: undefined,
    },
    /** The offline checks that raised a review (offline_stock_shortfall, offline_price_difference, ...). */
    offline_flags: { type: [String], default: undefined },
    /** Offline mode phase 4: a transfer/card part of this offline sale is with the payment reviewers (status Pending until approved). */
    payment_under_review: { type: Boolean, default: undefined },
    /** Offline mode phase 4: a reviewer or manager cancelled this offline sale and its stock was returned (status Voided). */
    cancelled: { type: new Schema({ by: Schema.Types.ObjectId, by_name: String, reason: String, at: Date }, { _id: false }), default: undefined },
    /** The open review of this sale (the CRM's credit_reviews), as the CRM sets it when someone flags a sale. */
    review_id: { type: Schema.Types.ObjectId, default: undefined },
  },
  { collection: 'sales', timestamps: true },
);

SaleSchema.index({ hub: 1, reversal_of: 1 });
SaleSchema.index({ hub: 1, date: -1 });
registerEngagementSaleEvents(SaleSchema);

export const CustomerSchema = new Schema(
  {
    email: String,
    customer_email: String,
    customer_type: { type: String, required: true },
    customer_name: { type: String, required: true },
    customer_phone: String,
    // More numbers for the same person, managed in the CRM.
    other_phones: { type: [String], default: undefined },
    customer_location: { type: Schema.Types.ObjectId, ref: 'Hub', required: true },
    assigned_agent: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    added_by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    joined_date: { type: Date, default: Date.now },
    total_orders: { type: Number, default: 0 },
    total_spent: { type: Number, default: 0 },
    // Offline mode phase 3: the till's id for a customer it created offline, so a resend finds it.
    pos_client_id: { type: String, index: { unique: true, sparse: true } },
  },
  { collection: 'customers', timestamps: true },
);

export const StockLogSchema = new Schema(
  {
    quantity_remaining: Number,
    item: { type: Schema.Types.ObjectId, ref: 'Product' },
    item_name: String,
    type: String,
    quantity: Number,
    uom: String,
    unit_cost: { type: Number, default: 0 },
    unit_price: { type: Number, default: 0 },
    reference_id: String,
    notes: String,
    agent: { type: Schema.Types.ObjectId, ref: 'User' },
    batch_number: String,
    carton_price: Number,
    carton_weight: Number,
    expiry_date: Date,
    supplier: String,
    from_hub: String,
    to_hub: String,
    reason: String,
    date: Date,
  },
  { collection: 'stocklogs', timestamps: true },
);

ProductSchema.plugin(productInventoryGuard);
StockLogSchema.plugin(stockLogInventoryGuard);
