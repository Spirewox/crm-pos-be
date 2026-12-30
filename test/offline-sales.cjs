// Build first (`pnpm build`), then: node --test test/offline-sales.cjs
// Real Nest routes and MongoDB transactions. Offline mode phase 3 (specs/pos-offline-phase-3-offline-cash-sales.md):
// a till sends the cash sales it made offline to POST /pos/offline-sales. The server always accepts them,
// takes stock FIFO up to each batch's saved balance and flags anything a manager should check.
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

describe('POST /pos/offline-sales', () => {
  let replica, app, db, base, jwt, deviceToken, pinToken;
  const hub = new Types.ObjectId(), otherHub = new Types.ObjectId();
  const cashier = new Types.ObjectId(), manager = new Types.ObjectId(), product = new Types.ObjectId(), carton = new Types.ObjectId(), customer = new Types.ObjectId();
  const device = { sub: 'device:till-a', role: 'device', hubId: String(hub), deviceId: 'till-a' };
  let saleCount = 0;

  async function api(path, body, auth = deviceToken, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(base + '/pos' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  /** A cash sale as the till queues it: 2 Rice at ₦100 (VAT included), made an hour ago. */
  function sale(overrides = {}) {
    const lines = overrides.lines || [{ productId: String(product), name: 'Rice', qty: 2, unitPrice: 10_000, discount: 0, saleUnit: 'Units' }];
    const total = lines.reduce((sum, l) => sum + l.unitPrice * l.qty - l.discount, 0) - (overrides.orderDiscount || 0);
    return { id: `till-a-offline-${++saleCount}`, deviceId: 'till-a', hubId: String(hub), storeId: String(hub), cashierId: String(cashier), cashierName: 'Ada',
      createdAt: new Date(Date.now() - 3_600_000).toISOString(), lines, subtotal: total, discount: 0, total, change: 0,
      payments: [{ method: 'Cash', amount: total, tendered: total }], status: 'completed', syncState: 'pending', offline: true,
      signIn: { mode: 'online' }, ...overrides };
  }
  const batches = async (item = product) => (await db.model('StockLog').find({ item, type: 'PURCHASE' }).sort({ date: 1 }).lean()).map(row => row.quantity_remaining);
  const currentStock = async (item = product) => (await db.model('Product').findById(item).lean()).current_stock;
  const review = async (saleId) => db.collection('credit_reviews').findOne({ sale: saleId });

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false'; process.env.POS_PAYMENT_RESERVATIONS_ENABLED = 'true';
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('offline-sales'); process.env.JWT_SECRET = 'local-test-only';
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); jwt = app.get(JwtService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
    deviceToken = jwt.sign(device);
    pinToken = jwt.sign({ sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'till-a' });
  });
  after(async () => { await app?.close(); await replica?.stop(); });
  beforeEach(async () => {
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    await db.collection('credit_reviews').deleteMany({}); await db.collection('crm_event_outbox').deleteMany({});
    const [cashierRole, managerRole] = await db.model('Role').create([{ name: 'cashier' }, { name: 'hub_manager' }]);
    await db.model('Hub').create([{ _id: hub, hub_name: 'Lagos', is_active: true, hub_manager: manager }, { _id: otherHub, hub_name: 'Abuja', is_active: true }]);
    await db.model('User').create([
      { _id: cashier, full_name: 'Ada Cashier', email: 'ada@example.test', username: 'ada', hub, role: cashierRole._id },
      { _id: manager, full_name: 'Bayo Manager', email: 'bayo@example.test', username: 'bayo', hub, role: managerRole._id },
    ]);
    await db.model('PosDevice').create([{ device_id: 'till-a', hub, staff_sign_ins: { [String(cashier)]: new Date() } }, { device_id: 'till-b', hub: otherHub }]);
    await db.model('Customer').create({ _id: customer, customer_name: 'Buyer', customer_phone: '08030000001', customer_type: 'b2c', customer_location: hub, assigned_agent: cashier, added_by: cashier });
    await db.model('Product').create([
      { _id: product, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 5, base_selling_price: 100, hub },
      { _id: carton, name: 'Panla', sku: 'PANLA', unit_of_measure: 'Carton', current_stock: 2, base_selling_price: 1500, carton_price: 30000, carton_weight: 20, hub },
    ]);
    // One at a time: the stock-log guard fences the product, and parallel writes in one transaction conflict.
    for (const log of [
        { item: product, type: 'PURCHASE', quantity: 3, quantity_remaining: 3, unit_cost: 50, batch_number: 'OLD', date: new Date('2026-01-01') },
        { item: product, type: 'PURCHASE', quantity: 2, quantity_remaining: 2, unit_cost: 60, batch_number: 'NEW', date: new Date('2026-02-01') },
        { item: carton, type: 'PURCHASE', quantity: 2, quantity_remaining: 2, unit_cost: 20000, batch_number: 'C1', date: new Date('2026-01-01') },
    ]) await db.transaction(async () => { await db.model('StockLog').create(log); });
    await db.collection('pos_payment_rollout').updateOne({ _id: 'reservations-v1' }, { $set: { ready: true } }, { upsert: true });
  });

  it('records a cash sale at the time it was made and takes stock FIFO', async () => {
    const body = sale({ lines: [{ productId: String(product), name: 'Rice', qty: 4, unitPrice: 10_000, discount: 0, saleUnit: 'Units' }], customerId: String(customer), customerName: 'Buyer' });
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.data.flags, []);
    const row = await db.model('Sale').findOne({ client_sale_id: body.id }).lean();
    assert.equal(row.offline, true); assert.equal(row.source, 'pos'); assert.equal(row.channel, 'POS');
    assert.equal(+row.date, +new Date(body.createdAt)); assert.equal(+row.recorded_at, +new Date(body.createdAt));
    assert.ok(Date.now() - +row.synced_at < 60_000);
    assert.equal(row.amount, 400); assert.equal(row.payment_type, 'Cash'); assert.equal(String(row.customer), String(customer));
    assert.deepEqual(row.items.map(i => [i.batch_number, i.stock_quantity]), [['OLD', 3], ['NEW', 1]]);
    assert.equal(row.profit_amount, 400 - (3 * 50 + 60));
    assert.deepEqual(await batches(), [0, 1]);
    assert.equal(await currentStock(), 1);
    assert.equal(await review(row._id), null);
  });

  // Palm Oil went from Liters to Units in the CRM (22 Dec 2026); a till that was offline still sends the old name.
  it('saves the unit the product has now, not an old one the till still holds', async () => {
    const body = sale({ lines: [
      { productId: String(product), name: 'Rice', qty: 2, unitPrice: 10_000, discount: 0, saleUnit: 'Liters' },
      { productId: String(carton), name: 'Panla', qty: 5, unitPrice: 150_000, discount: 0, saleUnit: 'Kg' },
    ] });
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.data.flags, []);
    const row = await db.model('Sale').findOne({ client_sale_id: body.id }).lean();
    assert.deepEqual(row.items.map(i => [i.product_name, i.quantity, i.unit, i.sale_unit]), [['Rice', 2, 'Units', 'Units'], ['Panla', 5, 'Kg', 'Kg']]);
    assert.equal(row.amount, 7_700);
    assert.equal(await currentStock(), 3);
  });

  it('returns the same sale when the till sends it again', async () => {
    const body = sale();
    const first = await api('/offline-sales', body), second = await api('/offline-sales', body);
    assert.equal(first.status, 201); assert.equal(second.status, 201);
    assert.equal(second.data.idempotent, true); assert.equal(second.data.data.id, first.data.data.id);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.deepEqual(await batches(), [1, 2]);
  });

  it('accepts a sale beyond the saved balances, flags the shortfall and never takes a batch below zero', async () => {
    const body = sale({ lines: [{ productId: String(product), name: 'Rice', qty: 7, unitPrice: 10_000, discount: 0, saleUnit: 'Units' }] });
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.data.flags, ['offline_stock_shortfall']);
    assert.deepEqual(await batches(), [0, 0]);
    assert.equal(await currentStock(), -2);
    const row = await db.model('Sale').findOne({ client_sale_id: body.id }).lean();
    assert.deepEqual(row.offline_shortfall.map(s => s.quantity), [2]);
    assert.equal(row.items.reduce((sum, i) => sum + i.stock_quantity, 0), 7);
    const flag = await review(row._id);
    assert.equal(flag.kind, 'sale'); assert.equal(flag.status, 'open'); assert.equal(flag.reason, 'offline_stock_shortfall'); assert.equal(flag.system, true);
    assert.equal(String(row.review_id), String(flag._id));
    assert.deepEqual(flag.offline_checks[0].items[0], { label: 'Rice', till: 'Sold 2 Units more', server: 'No batch balance left' });
    const event = await db.collection('crm_event_outbox').findOne({ type: 'credit.review.opened.v1' });
    assert.equal(event.payload.review_id, String(flag._id)); assert.equal(event.payload.kind, 'sale');
  });

  it('flags a price different from the server\'s and records the till\'s price', async () => {
    const body = sale({ lines: [{ productId: String(product), name: 'Rice', qty: 1, unitPrice: 9_000, discount: 0, saleUnit: 'Units' }] });
    const res = await api('/offline-sales', body);
    assert.deepEqual(res.data.data.flags, ['offline_price_difference']);
    const row = await db.model('Sale').findOne({ client_sale_id: body.id }).lean();
    assert.equal(row.amount, 90);
    const flag = await review(row._id);
    assert.deepEqual(flag.offline_checks[0].items[0], { label: 'Rice (per Units)', till: '₦90.00', server: '₦100.00' });
  });

  it('flags a sale by a cashier who has since been deactivated, or whose offline sign-in was over 3 days old', async () => {
    await db.model('User').updateOne({ _id: cashier }, { $set: { is_active: false } });
    const inactive = await api('/offline-sales', sale());
    assert.deepEqual(inactive.data.data.flags, ['offline_cashier']);
    await db.model('User').updateOne({ _id: cashier }, { $set: { is_active: true } });
    await db.model('PosDevice').updateOne({ device_id: 'till-a' }, { $set: { [`staff_sign_ins.${cashier}`]: new Date(Date.now() - 5 * 86_400_000) } });
    assert.deepEqual((await api('/offline-sales', sale({ signIn: { mode: 'offline' } }))).data.data.flags, ['offline_cashier']);
    // Signed in online when it was made: no sign-in check. (Five Rice in stock, so this third sale also runs short.)
    assert.ok(!(await api('/offline-sales', sale({ signIn: { mode: 'online' } }))).data.data.flags.includes('offline_cashier'));
  });

  it('flags an offline discount approval the server cannot verify, and accepts a good one', async () => {
    const lines = [{ productId: String(product), name: 'Rice', qty: 2, unitPrice: 10_000, discount: 2_000, saleUnit: 'Units' }];
    const good = await api('/offline-sales', sale({ lines, offlineApproval: { approverId: String(manager), approvedAt: new Date().toISOString(), discountKobo: 2_000, verifiedOffline: true } }));
    assert.deepEqual(good.data.data.flags, []);
    const bad = await api('/offline-sales', sale({ lines, offlineApproval: { approverId: String(cashier), approvedAt: new Date().toISOString(), discountKobo: 2_000, verifiedOffline: true } }));
    assert.equal(bad.status, 201);
    assert.deepEqual(bad.data.data.flags, ['offline_approval']);
    const flag = await review(new Types.ObjectId(bad.data.data.id));
    assert.equal(flag.offline_checks[0].items[0].server, 'Cannot approve discounts');
  });

  it('completes an open online checkout with the same clientSaleId instead of making a second sale', async () => {
    const checkout = await api('/checkouts', { clientSaleId: 'till-a-inflight', customerId: String(customer), paymentMode: 'full_payment',
      lines: [{ productId: String(product), qty: 2, saleUnit: 'Units', discount: 0 }] }, pinToken);
    assert.equal(checkout.status, 201, JSON.stringify(checkout.data));
    assert.equal((await db.model('Product').findById(product).lean()).reserved_stock, 2);
    const res = await api('/offline-sales', sale({ id: 'till-a-inflight', customerId: String(customer), customerName: 'Buyer' }));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.data.completedCheckout, true);
    assert.equal(await db.model('Sale').countDocuments({ client_sale_id: 'till-a-inflight' }), 1);
    const row = await db.model('PosCheckout').findOne({ client_sale_id: 'till-a-inflight' }).lean();
    assert.equal(row.status, 'completed'); assert.equal(row.confirmation_source, 'offline'); assert.equal(String(row.sale_id), res.data.data.id);
    const item = await db.model('Product').findById(product).lean();
    assert.equal(item.reserved_stock, 0); assert.equal(item.current_stock, 3);
    assert.deepEqual(await batches(), [1, 2]);
    assert.equal((await api('/offline-sales', sale({ id: 'till-a-inflight' }))).data.idempotent, true);
  });

  it('saves a customer added offline (matching by phone at this outlet) and flags one it cannot save', async () => {
    const added = await api('/offline-customers', { clientId: 'cus-till-a-1', name: 'New Buyer', phone: '08030000002', createdById: String(cashier), hubId: String(hub), deviceId: 'till-a' });
    assert.equal(added.status, 201, JSON.stringify(added.data));
    const again = await api('/offline-customers', { clientId: 'cus-till-a-1', name: 'New Buyer', phone: '08030000002', createdById: String(cashier), hubId: String(hub), deviceId: 'till-a' });
    assert.equal(again.data.data.id, added.data.data.id);
    const samePhone = await api('/offline-customers', { clientId: 'cus-till-a-2', name: 'Buyer again', phone: '08030000001', createdById: String(cashier) });
    assert.equal(samePhone.data.data.id, String(customer));
    await db.model('Customer').create({ customer_name: 'Elsewhere', customer_phone: '08030000009', customer_type: 'b2c', customer_location: otherHub, assigned_agent: cashier, added_by: cashier });
    const refused = await api('/offline-customers', { clientId: 'cus-till-a-3', name: 'Taken', phone: '08030000009', createdById: String(cashier) });
    assert.equal(refused.status, 400);
    const body = sale({ customerId: 'cus-till-a-3', customerName: 'Taken', newCustomer: { clientId: 'cus-till-a-3', name: 'Taken', phone: '08030000009' } });
    const res = await api('/offline-sales', body);
    assert.deepEqual(res.data.data.flags, ['offline_customer']);
    const row = await db.model('Sale').findOne({ client_sale_id: body.id }).lean();
    assert.equal(row.customer, null); assert.equal(row.customer_name, 'Walk-in'); assert.match(row.notes, /Taken \(08030000009\)/);
    const created = sale({ newCustomer: { clientId: 'cus-till-a-4', name: 'Fresh', phone: '08030000004' } });
    const ok = await api('/offline-sales', created);
    assert.deepEqual(ok.data.data.flags, []);
    assert.equal((await db.model('Sale').findOne({ client_sale_id: created.id }).lean()).customer_name, 'Fresh');
  });

  it('takes the weighed kg when a Kg product is sold by the carton', async () => {
    const laps = new Types.ObjectId();
    await db.model('Product').create({ _id: laps, name: 'Chicken Laps', sku: 'LAPS', unit_of_measure: 'Kg', current_stock: 50, base_selling_price: 4_800, carton_price: 46_000, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: laps, type: 'PURCHASE', quantity: 50, quantity_remaining: 50, unit_cost: 4_000, batch_number: 'L1', date: new Date('2026-01-01') }); });
    const line = { productId: String(laps), name: 'Chicken Laps', qty: 1, unitPrice: 4_600_000, discount: 0, saleUnit: 'Carton' };
    assert.equal((await api('/offline-sales', sale({ lines: [line] }))).status, 400);
    const res = await api('/offline-sales', sale({ lines: [{ ...line, saleWeightKg: 10.5 }] }));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.data.flags, []);
    assert.equal(await currentStock(laps), 39.5);
  });

  it('takes carton stock by the weighed kg', async () => {
    const body = sale({ lines: [{ productId: String(carton), name: 'Panla', qty: 1, unitPrice: 3_000_000, discount: 0, saleUnit: 'Carton', saleWeightKg: 25 }] });
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(await batches(carton), [0.75]);
    assert.equal(await currentStock(carton), 0.75);
  });

  it('refuses offline sales when the outlet turned them off, and from a till of another outlet', async () => {
    assert.equal((await api('/locations?deviceId=till-a', undefined, null)).data.data[0].offlineSales, true);
    await db.model('Hub').updateOne({ _id: hub }, { $set: { pos_offline_sales: false } });
    const off = await api('/offline-sales', sale());
    assert.equal(off.status, 403); assert.equal(off.data.message, 'Offline selling is turned off for this location');
    assert.equal((await api('/locations?deviceId=till-a', undefined, null)).data.data[0].offlineSales, false);
    await db.model('Hub').updateOne({ _id: hub }, { $set: { pos_offline_sales: true } });
    const moved = await api('/offline-sales', sale(), jwt.sign({ ...device, sub: 'device:till-b', deviceId: 'till-b' }));
    assert.equal(moved.status, 403);
    assert.equal(await db.model('Sale').countDocuments(), 0);
  });

  it('accepts the PIN session of the same till, and gives the till its customer list', async () => {
    assert.equal((await api('/offline-sales', sale(), pinToken)).status, 201);
    const list = await api('/customers/cache');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.data, [{ id: String(customer), name: 'Buyer', phone: '08030000001' }]);
  });

  it('knows a customer by any of their numbers, online and offline', async () => {
    await db.model('Customer').updateOne({ _id: customer }, { $set: { other_phones: ['09070000002'] } });
    assert.deepEqual((await api('/customers/cache')).data.data, [{ id: String(customer), name: 'Buyer', phone: '08030000001', otherPhones: ['09070000002'] }]);
    const found = await api('/customers?q=0907000', undefined, pinToken);
    assert.deepEqual(found.data.data.map((c) => c.id), [String(customer)]);
    const online = await api('/customers', { name: 'Buyer again', phone: '+2349070000002' }, pinToken);
    assert.equal(online.data.data.id, String(customer), JSON.stringify(online.data));
    const offline = await api('/offline-customers', { clientId: 'cus-till-a-other', name: 'Buyer again', phone: '09070000002', createdById: String(cashier) });
    assert.equal(offline.data.data.id, String(customer), JSON.stringify(offline.data));
  });
});
