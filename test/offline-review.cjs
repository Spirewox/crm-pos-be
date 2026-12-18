// Build first (`pnpm build`), then: node --test test/offline-review.cjs
// Real Nest routes and MongoDB transactions. Offline mode phase 4 (specs/pos-offline-phase-4-offline-transfer-card.md):
// a till takes transfer or card payments offline with a reference and/or a receipt photo. On sync the sale is
// recorded (phase 3 rules) and a checkout opens in payment review with one part per transfer/card payment; the
// photo follows on POST /pos/checkouts/:id/payment-review with the same clientSubmissionId (device token is fine).
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

describe('offline transfer and card payments', () => {
  let replica, app, db, service, base, deviceToken, pinToken, managerToken;
  const hub = new Types.ObjectId(), cashier = new Types.ObjectId(), manager = new Types.ObjectId(), customer = new Types.ObjectId(), product = new Types.ObjectId();
  const reviewer = new Types.ObjectId();
  const device = { sub: 'device:till-a', role: 'device', hubId: String(hub), deviceId: 'till-a' };
  const stored = [];
  let storageUp = true;
  let saleCount = 0;

  async function api(path, body, auth = deviceToken) {
    const response = await fetch(base + '/pos' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  /** An offline sale as the till queues it: 2 Rice at ₦100 = ₦200 (20 000 kobo), made an hour ago. */
  function sale(payments, overrides = {}) {
    const total = 20_000;
    return { id: `till-a-offline-${++saleCount}`, deviceId: 'till-a', hubId: String(hub), storeId: String(hub), cashierId: String(cashier), cashierName: 'Ada',
      createdAt: new Date(Date.now() - 3_600_000).toISOString(), lines: [{ productId: String(product), name: 'Rice', qty: 2, unitPrice: 10_000, discount: 0, saleUnit: 'Units' }],
      subtotal: total, discount: 0, total, change: 0, payments, status: 'payment_review', syncState: 'pending', offline: true, signIn: { mode: 'online' }, ...overrides };
  }
  const transfer = (amount, n = 1, extra = {}) => ({ method: 'Transfer', amount, reference: 'BANK-' + n, clientSubmissionId: `sub-${saleCount + 1}-${n}`, ...extra });
  /** The photo the outbox sends after the sale: multipart, like the till's review form. */
  async function photo(checkoutId, clientSubmissionId, auth = deviceToken, withFile = true) {
    const form = new FormData();
    form.append('clientSubmissionId', clientSubmissionId);
    form.append('method', 'Transfer');
    form.append('amountKobo', '20000');
    if (withFile) form.append('photo', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], { type: 'image/jpeg' }), 'receipt.jpg');
    const response = await fetch(`${base}/pos/checkouts/${checkoutId}/payment-review`, { method: 'POST', headers: { Authorization: `Bearer ${auth}` }, body: form });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  // The CRM's guarded decision, then one worker tick (as test/split-payments.cjs).
  async function decide(id, action, reason = 'Checked the bank', submissionId) {
    const row = await db.model('PosCheckout').findById(id).lean();
    const submission = submissionId ? row.payment_review.submissions.find(s => s.id === submissionId) : row.payment_review.submissions.find(s => !s.decision);
    const result = await db.collection('pos_checkouts').updateOne({ _id: row._id, status: { $in: ['awaiting', 'review', 'payment_review'] }, 'payment_review.state': 'waiting',
      'payment_review.submissions': { $elemMatch: { id: submission.id, decision: { $exists: false } } } },
    { $set: { 'payment_review.state': 'deciding', 'payment_review.decision': { action, submission_id: submission.id, reason, by: reviewer, by_name: 'Reviewer', at: new Date() } } });
    await service.tick();
    return result.modifiedCount;
  }
  const checkout = id => db.model('PosCheckout').findById(id).lean();
  const saleRow = id => db.model('Sale').findOne({ client_sale_id: id }).lean();
  const currentStock = async () => (await db.model('Product').findById(product).lean()).current_stock;
  // The batch's saved balance, over its receipt and any stock returned to it.
  const batch = async () => (await db.model('StockLog').find({ item: product, batch_number: '001', quantity: { $gt: 0 } }).lean()).reduce((sum, row) => sum + (row.quantity_remaining || 0), 0);

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false'; process.env.POS_PAYMENT_RESERVATIONS_ENABLED = 'true'; process.env.POS_LIVE_ENABLED = 'true';
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('offline-review'); process.env.JWT_SECRET = 'local-test-only';
    // Receipt photos go to a private bucket; here they are kept in memory (or refused, as when storage is down).
    const photos = require('../dist/pos/payment-review-photo');
    photos.storeReceiptPhoto = async (key, type, body) => {
      if (!storageUp) { const { ServiceUnavailableException } = require('@nestjs/common'); throw new ServiceUnavailableException('Receipt photos are unavailable right now.'); }
      stored.push({ key, type, size: body.length });
    };
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module'), { CheckoutService } = require('../dist/pos/checkout.service');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); service = app.get(CheckoutService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
    const jwt = app.get(JwtService);
    deviceToken = jwt.sign(device);
    pinToken = jwt.sign({ sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'till-a' });
    managerToken = jwt.sign({ sub: String(manager), role: 'manager', hubId: String(hub), deviceId: 'till-a' });
  });
  after(async () => { delete process.env.POS_LIVE_ENABLED; await app?.close(); await replica?.stop(); });
  beforeEach(async () => {
    stored.length = 0; storageUp = true;
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    for (const name of ['credit_reviews', 'crm_event_outbox', 'pos_cash_to_give_back', 'pos_live_notices', 'auditlogs']) await db.collection(name).deleteMany({});
    const [cashierRole, managerRole] = await db.model('Role').create([{ name: 'cashier' }, { name: 'hub_manager' }]);
    await db.model('Hub').create({ _id: hub, hub_name: 'Lagos', is_active: true, hub_manager: manager });
    await db.model('User').create([
      { _id: cashier, full_name: 'Ada Cashier', email: 'ada@example.test', username: 'ada', hub, role: cashierRole._id },
      { _id: manager, full_name: 'Bayo Manager', email: 'bayo@example.test', username: 'bayo', hub, role: managerRole._id },
    ]);
    await db.model('PosDevice').create({ device_id: 'till-a', hub, staff_sign_ins: { [String(cashier)]: new Date() } });
    await db.model('Customer').create({ _id: customer, customer_name: 'Buyer', customer_type: 'b2c', customer_location: hub, assigned_agent: cashier, added_by: cashier });
    await db.model('Product').create({ _id: product, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 10, base_selling_price: 100, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: product, type: 'PURCHASE', quantity: 10, quantity_remaining: 10, unit_cost: 50, batch_number: '001', date: new Date('2026-01-01') }); });
    await db.collection('pos_payment_rollout').updateOne({ _id: 'reservations-v1' }, { $set: { ready: true } }, { upsert: true });
  });

  it('records an offline transfer sale as a checkout in payment review with its reference, then takes the photo', async () => {
    const body = sale([transfer(20_000, 1, { hasPhoto: true })]);
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const { checkoutId, checkoutStatus, reviewSubmissions } = res.data.data;
    assert.ok(checkoutId); assert.equal(checkoutStatus, 'payment_review');
    assert.deepEqual(reviewSubmissions.map(s => s.clientSubmissionId), [body.payments[0].clientSubmissionId]);

    // The goods left: stock is taken at once (phase 3 rules), nothing is held.
    assert.equal(await currentStock(), 8); assert.equal(await batch(), 8);
    const row = await checkout(checkoutId);
    assert.equal(row.status, 'payment_review'); assert.equal(row.reservation_state, 'consumed'); assert.equal(row.customer, undefined);
    assert.equal(+new Date(row.offline.recorded_at), +new Date(body.createdAt));
    assert.deepEqual(row.parts.map(p => [p.method, p.status, p.amount_kobo, p.reference]), [['Transfer', 'under_review', 20_000, 'BANK-1']]);
    const [submission] = row.payment_review.submissions;
    assert.equal(row.payment_review.state, 'waiting');
    assert.equal(submission.offline, true); assert.equal(submission.photo_pending, true); assert.equal(submission.reference, 'BANK-1');
    assert.equal(String(submission.submitted_by), String(cashier)); assert.equal(+new Date(submission.recorded_at), +new Date(body.createdAt));
    assert.equal(row.receipt.status, 'payment_review');
    const event = await db.collection('crm_event_outbox').findOne({ type: 'pos.payment_review.submitted.v1' });
    assert.equal(event.payload.checkout_id, checkoutId); assert.equal(event.payload.offline, true); assert.equal(event.payload.has_photo, true);

    // The sale exists, Pending while the money is under review.
    const recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Pending'); assert.equal(recorded.payment_under_review, true); assert.equal(recorded.amount_paid, 0);
    assert.equal(recorded.payment_type, 'Transfer');
    assert.deepEqual(recorded.payments.map(p => [p.method, p.amount, p.reference, p.status]), [['Transfer', 200, 'BANK-1', 'under_review']]);

    // The photo follows with the device token; sending it again changes nothing.
    const sent = await photo(checkoutId, body.payments[0].clientSubmissionId);
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(sent.data.paymentReview.submissions[0].hasPhoto, true);
    const again = await photo(checkoutId, body.payments[0].clientSubmissionId);
    assert.equal(again.status, 201);
    assert.equal(stored.length, 1); assert.match(stored[0].key, new RegExp(`${checkoutId}/${submission.id}`));
    const after = (await checkout(checkoutId)).payment_review.submissions[0];
    assert.equal(after.photo_pending, undefined); assert.ok(after.photo_key); assert.equal(after.photo_type, 'image/jpeg');
  });

  it('keeps the photo pending when storage is down, so the till keeps its copy and tries again', async () => {
    const body = sale([transfer(20_000, 1, { reference: '', hasPhoto: true })]);
    const { checkoutId } = (await api('/offline-sales', body)).data.data;
    storageUp = false;
    const failed = await photo(checkoutId, body.payments[0].clientSubmissionId);
    assert.equal(failed.status, 503);
    assert.equal((await checkout(checkoutId)).payment_review.submissions[0].photo_pending, true);
    storageUp = true;
    assert.equal((await photo(checkoutId, body.payments[0].clientSubmissionId, pinToken)).status, 201);
    assert.equal((await checkout(checkoutId)).payment_review.submissions[0].photo_pending, undefined);
  });

  it('approving the transfer completes the checkout and marks the sale paid', async () => {
    const body = sale([transfer(20_000)]);
    const { checkoutId } = (await api('/offline-sales', body)).data.data;
    assert.equal(await decide(checkoutId, 'approve'), 1);
    const row = await checkout(checkoutId);
    assert.equal(row.status, 'completed'); assert.equal(row.payment_review.state, 'approved'); assert.equal(row.receipt.status, 'completed');
    assert.equal(String(row.sale_id), String((await saleRow(body.id))._id));
    const recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Paid'); assert.equal(recorded.amount_paid, 200); assert.equal(recorded.payment_under_review, undefined);
    assert.deepEqual(recorded.payments.map(p => [p.method, p.amount, p.status, p.confirmed_by_name]), [['Transfer', 200, undefined, 'Reviewer']]);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.equal(await currentStock(), 8);
    assert.ok(await db.collection('pos_live_notices').findOne({ kind: 'payment-confirmed' }));
  });

  it('rejecting sends the till a notification; the cashier collects cash and the sale completes', async () => {
    const body = sale([transfer(20_000)]);
    const { checkoutId } = (await api('/offline-sales', body)).data.data;
    await decide(checkoutId, 'reject', 'No transfer found');
    const notice = await db.collection('pos_live_notices').findOne({ kind: 'payment-review-rejected' });
    assert.equal(notice.message, 'No transfer found'); assert.equal(notice.audience.tillId, 'till-a');
    let row = await checkout(checkoutId);
    assert.equal(row.status, 'payment_review'); assert.equal(row.payment_review.state, 'rejected');
    let recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Pending'); assert.deepEqual(recorded.payments, []); assert.equal(recorded.payment_under_review, undefined);
    // The rejection lists it among the till's open reviews; the cashier takes the money again in cash.
    const open = await api('/checkouts?paymentReview=open', undefined, pinToken);
    assert.deepEqual(open.data.data.map(c => c.id), [checkoutId]);
    const paid = await api(`/checkouts/${checkoutId}/confirm-received`, { amountKobo: 20_000, clientPartId: 'cash-again', actualMethod: 'Cash', account: 'Cash drawer', reason: 'Transfer rejected', confirmed: true }, pinToken);
    assert.equal(paid.status, 201, JSON.stringify(paid.data)); assert.equal(paid.data.status, 'completed');
    recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Paid'); assert.equal(recorded.payment_type, 'Cash'); assert.equal(recorded.amount_paid, 200);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    row = await checkout(checkoutId);
    assert.deepEqual(row.parts.map(p => [p.method, p.status]), [['Transfer', 'rejected'], ['Cash', 'confirmed']]);
  });

  it('cancelling voids the sale, returns its stock and lists the cash taken to give back', async () => {
    const body = sale([{ method: 'Cash', amount: 5_000, tendered: 5_000 }, transfer(15_000)], { customerId: String(customer), customerName: 'Buyer' });
    const { checkoutId } = (await api('/offline-sales', body)).data.data;
    assert.equal(await currentStock(), 8);
    await decide(checkoutId, 'cancel', 'Customer never paid');
    const row = await checkout(checkoutId);
    assert.equal(row.status, 'cancelled');
    assert.deepEqual(row.parts.map(p => [p.method, p.status]), [['Cash', 'confirmed'], ['Transfer', 'cancelled']]);
    const recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Voided'); assert.equal(recorded.cancelled.reason, 'Customer never paid'); assert.equal(recorded.cancelled.by_name, 'Reviewer');
    assert.equal(await currentStock(), 10); assert.equal(await batch(), 10);
    const returned = await db.model('StockLog').findOne({ type: 'RETURN' }).lean();
    assert.equal(returned.quantity, 2); assert.equal(returned.batch_number, '001'); assert.equal(returned.reference_id, body.id);
    const giveBack = await db.collection('pos_cash_to_give_back').findOne({ checkout: row._id });
    assert.equal(giveBack.amount_kobo, 5_000); assert.equal(giveBack.parts[0].method, 'Cash');
    assert.equal((await db.collection('pos_live_notices').findOne({ kind: 'payment-review-cancelled' })).message, 'Customer never paid');
    // A second tick or cancel changes nothing.
    await service.tick();
    assert.equal(await currentStock(), 10);
  });

  it('splits a payment between cash and card: the cash is confirmed, only the card is reviewed', async () => {
    const body = sale([{ method: 'Cash', amount: 8_000, tendered: 10_000 }, { method: 'Card', amount: 12_000, reference: 'POS-77', clientSubmissionId: 'card-1' }]);
    const res = await api('/offline-sales', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const row = await checkout(res.data.data.checkoutId);
    assert.equal(row.status, 'payment_review');
    assert.deepEqual(row.parts.map(p => [p.method, p.channel, p.status, p.amount_kobo]), [['Cash', 'manual', 'confirmed', 8_000], ['Card', 'review', 'under_review', 12_000]]);
    assert.equal(row.payment_review.submissions.length, 1); assert.equal(row.payment_review.submissions[0].amount_kobo, 12_000);
    let recorded = await saleRow(body.id);
    assert.equal(recorded.payment_type, 'Mixed'); assert.equal(recorded.amount_paid, 80);
    assert.deepEqual(recorded.payments.map(p => [p.method, p.amount, p.status]), [['Cash', 80, undefined], ['POS', 120, 'under_review']]);
    await decide(row._id, 'approve');
    recorded = await saleRow(body.id);
    assert.equal(recorded.status, 'Paid'); assert.equal(recorded.amount_paid, 200);
    assert.deepEqual(recorded.payments.map(p => [p.method, p.amount, p.status]), [['Cash', 80, undefined], ['POS', 120, undefined]]);
  });

  it('a repeated sale or photo with the same ids is harmless', async () => {
    const body = sale([transfer(20_000, 1, { hasPhoto: true })]);
    const first = await api('/offline-sales', body), second = await api('/offline-sales', body);
    assert.equal(second.status, 201); assert.equal(second.data.idempotent, true);
    assert.equal(second.data.data.checkoutId, first.data.data.checkoutId);
    assert.deepEqual(second.data.data.reviewSubmissions, first.data.data.reviewSubmissions);
    assert.equal(await db.model('PosCheckout').countDocuments(), 1);
    assert.equal(await db.collection('crm_event_outbox').countDocuments({ type: 'pos.payment_review.submitted.v1' }), 1);
    await photo(first.data.data.checkoutId, body.payments[0].clientSubmissionId);
    await photo(first.data.data.checkoutId, body.payments[0].clientSubmissionId, pinToken);
    assert.equal(stored.length, 1);
    assert.equal((await checkout(first.data.data.checkoutId)).payment_review.submissions.length, 1);
    assert.equal(await currentStock(), 8);
  });

  it('refuses payments a till cannot take offline', async () => {
    const refused = async (payments) => (await api('/offline-sales', sale(payments))).status;
    assert.equal(await refused([{ method: 'Transfer', amount: 20_000, clientSubmissionId: 'x' }]), 400); // neither reference nor photo
    assert.equal(await refused([{ method: 'Credit', amount: 20_000 }]), 400);
    assert.equal(await refused([{ method: 'Moniepoint', amount: 20_000 }]), 400);
    assert.equal(await refused([transfer(25_000)]), 400);
    assert.equal(await refused([{ method: 'Transfer', amount: 20_000, reference: 'R' }]), 400); // no clientSubmissionId
    assert.equal(await db.model('Sale').countDocuments(), 0);
    // The device token can only add photos to payments taken offline.
    const online = await api('/checkouts', { clientSaleId: 'online-1', customerId: String(customer), paymentMode: 'full_payment',
      lines: [{ productId: String(product), qty: 1, saleUnit: 'Units', discount: 0 }] }, pinToken);
    assert.equal(online.status, 201, JSON.stringify(online.data));
    assert.equal((await photo(online.data.id, 'whatever')).status, 400);
  });

  it('an online checkout the network cut off becomes the offline sale\'s review, without a second hold or sale', async () => {
    const online = await api('/checkouts', { clientSaleId: 'cut-off', customerId: String(customer), paymentMode: 'full_payment',
      lines: [{ productId: String(product), qty: 2, saleUnit: 'Units', discount: 0 }] }, pinToken);
    assert.equal(online.status, 201, JSON.stringify(online.data));
    assert.equal((await db.model('Product').findById(product).lean()).reserved_stock, 2);
    const res = await api('/offline-sales', sale([transfer(20_000)], { id: 'cut-off', customerId: String(customer), customerName: 'Buyer' }));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.data.checkoutId, online.data.id); assert.equal(res.data.data.completedCheckout, false);
    const row = await checkout(online.data.id);
    assert.equal(row.status, 'payment_review'); assert.equal(row.reservation_state, 'consumed'); assert.ok(row.offline);
    const product_ = await db.model('Product').findById(product).lean();
    assert.equal(product_.reserved_stock, 0); assert.equal(product_.current_stock, 8);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    await decide(row._id, 'approve');
    assert.equal((await checkout(online.data.id)).status, 'completed');
    assert.equal(await db.model('Sale').countDocuments(), 1);
  });

  // Paid in part online (₦50 cash confirmed), then the network went and the till sold it offline under the same clientSaleId.
  async function partPaidOnline(id) {
    const online = await api('/checkouts', { clientSaleId: id, customerId: String(customer), paymentMode: 'full_payment',
      lines: [{ productId: String(product), qty: 2, saleUnit: 'Units', discount: 0 }] }, pinToken);
    assert.equal(online.status, 201, JSON.stringify(online.data));
    const paid = await api(`/checkouts/${online.data.id}/confirm-received`, { amountKobo: 5_000, clientPartId: 'online-cash', actualMethod: 'Cash',
      account: 'Cash drawer', reason: 'Split payment', confirmed: true }, pinToken);
    assert.equal(paid.status, 201, JSON.stringify(paid.data));
    return online.data.id;
  }
  const counted = row => row.parts.filter(p => p.status === 'confirmed' || p.status === 'under_review').reduce((sum, p) => sum + p.amount_kobo, 0);

  it('an online checkout with cash confirmed, then an offline transfer: only the rest is counted, never the money twice', async () => {
    const id = await partPaidOnline('part-paid-1');
    // The till took ₦150 by transfer offline, and (as it thinks) ₦50 cash: the cash is already confirmed online.
    const res = await api('/offline-sales', sale([{ method: 'Cash', amount: 5_000 }, transfer(15_000)], { id: 'part-paid-1', customerId: String(customer), customerName: 'Buyer' }));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.data.checkoutId, id);
    const row = await checkout(id);
    assert.equal(row.status, 'payment_review');
    assert.deepEqual(row.parts.filter(p => p.status !== 'cancelled').map(p => [p.method, p.amount_kobo, p.status]), [['Cash', 5_000, 'confirmed'], ['Transfer', 15_000, 'under_review']]);
    assert.equal(counted(row), 20_000);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    await decide(id, 'approve');
    const done = await checkout(id);
    assert.equal(done.status, 'completed'); assert.equal(counted(done), 20_000);
    const record = await saleRow('part-paid-1');
    assert.equal(record.status, 'Paid'); assert.equal(record.amount_paid, 200);
    assert.equal(record.payments.reduce((sum, p) => sum + p.amount, 0), 200);
  });

  it('an online checkout with cash confirmed, then offline cash for the whole sale: the offline cash covers only the rest', async () => {
    const id = await partPaidOnline('part-paid-2');
    const res = await api('/offline-sales', sale([{ method: 'Cash', amount: 20_000 }], { id: 'part-paid-2', customerId: String(customer), customerName: 'Buyer', status: 'completed' }));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.data.completedCheckout, true);
    const row = await checkout(id);
    assert.equal(row.status, 'completed');
    assert.deepEqual(row.parts.filter(p => p.status === 'confirmed').map(p => [p.client_part_id, p.amount_kobo]), [['online-cash', 5_000], ['part-paid-2:offline-cash', 15_000]]);
    const record = await saleRow('part-paid-2');
    assert.equal(record.status, 'Paid'); assert.equal(record.amount_paid, 200);
    assert.deepEqual(record.payments.map(p => [p.method, p.amount]), [['Cash', 50], ['Cash', 150]]);
    assert.equal(await currentStock(), 8);
  });

  it('refuses offline transfer or card payments that would pay more than what the online checkout still owes', async () => {
    const id = await partPaidOnline('part-paid-3');
    const res = await api('/offline-sales', sale([transfer(20_000)], { id: 'part-paid-3', customerId: String(customer), customerName: 'Buyer' }));
    assert.equal(res.status, 400);
    assert.match(res.data.message, /₦50\.00 of this sale was paid before the till went offline.*more than the ₦150\.00 still to pay/);
    // Nothing recorded: no sale, the online checkout and its hold are as they were.
    assert.equal(await db.model('Sale').countDocuments(), 0);
    const row = await checkout(id);
    assert.equal(row.status, 'awaiting'); assert.equal(row.reservation_state, 'held');
    assert.equal(counted(row), 5_000);
    assert.equal(await currentStock(), 10);
  });

  it('a manager can cancel an offline sale left unfinished after a rejection, and its stock comes back', async () => {
    const body = sale([{ method: 'Cash', amount: 10_000 }, transfer(10_000)]);
    const { checkoutId } = (await api('/offline-sales', body)).data.data;
    await decide(checkoutId, 'reject', 'Wrong account');
    const cancelled = await api(`/checkouts/${checkoutId}/abandon`, { reason: 'Customer left' }, managerToken);
    assert.equal(cancelled.status, 201, JSON.stringify(cancelled.data)); assert.equal(cancelled.data.status, 'cancelled');
    assert.equal((await saleRow(body.id)).status, 'Voided');
    assert.equal(await currentStock(), 10);
    assert.equal((await db.collection('pos_cash_to_give_back').findOne({ client_sale_id: body.id })).amount_kobo, 10_000);
  });
});
