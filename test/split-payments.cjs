// Build first (`pnpm build`), then: node --test test/split-payments.cjs
// Real Nest routes, MongoDB transactions and a local Moniepoint simulation. Split payments
// (specs/pos-split-payments.md): one checkout paid in parts, in any order, by cash, Moniepoint
// and transfer/card sent to payment review, until the parts add up to the amount due.
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

describe('split payments', () => {
  let replica, app, db, service, base, provider, token, managerToken;
  const hub = new Types.ObjectId(), cashier = new Types.ObjectId(), manager = new Types.ObjectId(), customer = new Types.ObjectId(), product = new Types.ObjectId();
  const reviewer = new Types.ObjectId();
  const requests = new Map();
  const actor = { sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'till-1' };
  // 2 × ₦100 = ₦200 (20 000 kobo).
  const draft = (id, overrides = {}) => ({ clientSaleId: id, customerId: String(customer), paymentMode: 'full_payment',
    lines: [{ productId: String(product), qty: 2, saleUnit: 'Units', discount: 0 }], ...overrides });

  async function api(path, body) {
    const response = await fetch(base + '/pos' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  const get = async id => (await api('/checkouts/' + id)).data;
  async function asManager(path, body) {
    const response = await fetch(base + '/pos' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerToken}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  // What the CRM writes when a reviewer cancels an unfinished checkout, then one worker tick.
  async function crmCancel(id, reason = 'Customer left') {
    const result = await db.collection('pos_checkouts').updateOne({ _id: new Types.ObjectId(id), status: { $in: ['awaiting', 'review', 'payment_review'] }, abandon_request: { $exists: false } },
      { $set: { abandon_request: { by: reviewer, by_name: 'Reviewer', reason, at: new Date() } }, $unset: { abandon_error: '' } });
    await service.tick();
    return result.modifiedCount;
  }
  async function create(id, overrides) { const r = await api('/checkouts', draft(id, overrides)); assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data; }
  const cash = (row, amountKobo, clientPartId = 'cash-' + amountKobo) => api(`/checkouts/${row.id}/confirm-received`, {
    amountKobo, clientPartId, actualMethod: 'Cash', account: 'Cash drawer', reason: 'Split payment', confirmed: true });
  const moniepoint = (row, extra = {}) => api(`/checkouts/${row.id}/payment-attempts`, { clientAttemptId: 'mp-' + Math.random(), provider: 'moniepoint', method: 'any', ...extra });
  async function review(row, amountKobo, fields = {}) {
    const form = new FormData();
    const values = { clientSubmissionId: 'review-' + amountKobo + '-' + (fields.n || 1), method: 'Transfer', amountKobo: String(amountKobo), reference: 'bank-ref', ...fields };
    delete values.n;
    for (const [key, value] of Object.entries(values)) form.append(key, String(value));
    const response = await fetch(base + '/pos/checkouts/' + row.id + '/payment-review', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: response.status, data: await response.json() };
  }
  // The CRM's guarded decision (any open submission, while the checkout is still open), then one worker tick.
  async function decide(id, action, reason = 'Checked the bank', submissionId) {
    const row = await db.model('PosCheckout').findById(id).lean();
    const submission = submissionId ? row.payment_review.submissions.find(s => s.id === submissionId) : row.payment_review.submissions.find(s => !s.decision);
    const result = await db.collection('pos_checkouts').updateOne({ _id: row._id, status: { $in: ['awaiting', 'review', 'payment_review'] }, 'payment_review.state': 'waiting',
      'payment_review.submissions': { $elemMatch: { id: submission.id, decision: { $exists: false } } } },
    { $set: { 'payment_review.state': 'deciding', 'payment_review.decision': { action, submission_id: submission.id, reason, by: reviewer, by_name: 'Reviewer', at: new Date() } } });
    await service.tick();
    return result.modifiedCount;
  }
  async function pay(attemptRow) {
    const reference = attemptRow.reference;
    const received = requests.get(reference);
    if (received) received.paid = true;
    const body = { eventId: `body-${reference}`, eventType: 'V1_POS_TRANSFER_TRANSACTION',
      data: { businessId: 100, businessOwnerId: 101, terminalSerial: 'SERIAL-1', amount: attemptRow.payableKobo,
        merchantReference: reference, transactionReference: `txn-${reference}`, transactionType: 'POS_TRANSFER',
        transactionStatus: 'COMPLETED', responseCode: '20000' } };
    const raw = JSON.stringify(body), eventId = `event-${body.data.transactionReference}`, timestamp = String(Date.now());
    const signature = crypto.createHmac('sha256', 'test-webhook-secret').update(`${eventId}__${timestamp}__${raw}`).digest('base64');
    const response = await fetch(base + '/pos/webhooks/moniepoint/lagos', { method: 'POST', body: raw,
      headers: { 'Content-Type': 'application/json', 'moniepoint-webhook-id': eventId, 'moniepoint-webhook-timestamp': timestamp, 'moniepoint-webhook-signature': signature } });
    assert.equal(response.status, 201);
    await service.tick();
  }
  const stock = async () => { const item = await db.model('Product').findById(product).lean(); return { current: item.current_stock, reserved: item.reserved_stock || 0 }; };
  const sale = id => db.model('Sale').findOne({ client_sale_id: id }).lean();

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false'; process.env.POS_PAYMENT_RESERVATIONS_ENABLED = 'true';
    process.env.POS_PAYMENT_RECONCILIATION_MODE = 'legacy';
    process.env.MONIEPOINT_ENABLED = 'true'; process.env.MONIEPOINT_TEST_API_KEY = 'test-key'; process.env.MONIEPOINT_TEST_SECRET = 'test-webhook-secret';
    process.env.MONIEPOINT_ACCOUNTS_JSON = JSON.stringify({ lagos: { businessId: '100', businessOwnerId: '101', apiKeyEnv: 'MONIEPOINT_TEST_API_KEY', webhookSecretEnv: 'MONIEPOINT_TEST_SECRET' } });
    process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify({ 'till-1': { hubId: String(hub), accountKey: 'lagos', terminalSerial: 'SERIAL-1' } });
    process.env.MONIEPOINT_HTTP_TIMEOUT_MS = '1000'; process.env.POS_LIVE_ENABLED = 'true';
    provider = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const path = new URL(req.url, 'http://localhost').pathname;
      const json = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (path === '/v1/transactions' && req.method === 'POST') { const body = JSON.parse(raw); requests.set(body.merchantReference, { ...body, paid: false }); return json({}, 202); }
      if (path.startsWith('/v1/transactions/merchants/')) {
        const ref = decodeURIComponent(path.split('/').pop()), row = requests.get(ref);
        if (!row) return json({}, 404);
        return json({ merchantReference: ref, businessOwnerId: 101, terminalSerial: row.terminalSerial, processingStatus: row.paid ? 'PROCESSED' : 'PENDING',
          responseCode: row.paid ? '20000' : null, actualAmount: row.paid ? row.amount : null, transactionReference: `txn-${ref}`, actualPaymentMethod: 'POS_TRANSFER' });
      }
      return json({ message: 'Simulation endpoint not defined' }, 501);
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    process.env.MONIEPOINT_API_BASE_URL = `http://127.0.0.1:${provider.address().port}`;
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('split-payments'); process.env.JWT_SECRET = 'local-test-only';
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module'), { CheckoutService } = require('../dist/pos/checkout.service');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); service = app.get(CheckoutService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
    token = app.get(JwtService).sign(actor);
    managerToken = app.get(JwtService).sign({ ...actor, sub: String(manager), role: 'manager' });
  });
  after(async () => { delete process.env.POS_LIVE_ENABLED; await app?.close(); await replica?.stop(); if (provider) await new Promise(resolve => provider.close(resolve)); });
  beforeEach(async () => {
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    await db.db.collection('pos_cash_to_give_back').deleteMany({}); await db.db.collection('pos_live_notices').deleteMany({}); await db.db.collection('auditlogs').deleteMany({});
    requests.clear();
    const cashierRole = await db.model('Role').create({ name: 'cashier' }), managerRole = await db.model('Role').create({ name: 'hub_manager' });
    await db.model('Hub').create({ _id: hub, hub_name: 'Lagos', hub_manager: manager, is_active: true });
    await db.model('User').create([{ _id: cashier, full_name: 'Cashier', email: 'cashier@example.test', hub, role: cashierRole._id }, { _id: manager, full_name: 'Manager', hub, role: managerRole._id }]);
    await db.model('PosDevice').create({ device_id: 'till-1', hub });
    await db.model('Customer').create({ _id: customer, customer_name: 'Buyer', customer_type: 'b2c', customer_location: hub, assigned_agent: cashier, added_by: cashier });
    await db.model('Product').create({ _id: product, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 10, base_selling_price: 100, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: product, type: 'PURCHASE', quantity: 10, unit_price: 100, unit_cost: 50, batch_number: '001', date: new Date() }); });
    await db.collection('pos_payment_rollout').updateOne({ _id: 'reservations-v1' }, { $set: { ready: true } }, { upsert: true });
  });

  it('takes cash then Moniepoint for the rest, and records a Mixed sale with both parts', async () => {
    const row = await create('cash-moniepoint');
    assert.equal(row.remainingKobo, 20000);
    const first = await cash(row, 5000, 'part-1');
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.status, 'awaiting');
    assert.equal(first.data.paidKobo, 5000);
    assert.equal(first.data.remainingKobo, 15000);
    // The same part sent again changes nothing.
    assert.equal((await cash(row, 5000, 'part-1')).data.parts.length, 1);
    const pushed = await moniepoint(row);
    assert.equal(pushed.status, 201, JSON.stringify(pushed.data));
    const attemptRow = pushed.data.attempts[0];
    assert.equal(attemptRow.amountKobo, 15000);
    assert.equal(pushed.data.heldKobo, 15000);
    assert.equal(pushed.data.remainingKobo, 0);
    assert.equal(requests.get(attemptRow.reference).amount, 15000);
    await pay(attemptRow);
    const done = await get(row.id);
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.receipt.payments.map(p => [p.method, p.amount]), [['Cash', 5000], ['Transfer', 15000]]);
    assert.equal(done.receipt.receiptPayment.provider, 'split');
    const record = await sale('cash-moniepoint');
    assert.equal(record.payment_type, 'Mixed');
    assert.deepEqual(record.payments.map(p => [p.method, p.amount, p.channel]), [['Cash', 50, 'manual'], ['Transfer', 150, 'moniepoint']]);
    assert.equal(String(record.payments[0].confirmed_by), String(cashier));
    assert.equal(record.amount_paid, 200);
    assert.deepEqual(await stock(), { current: 8, reserved: 0 });
  });

  it('pushes Moniepoint for a typed amount first, holds it, and refuses a part bigger than what is left', async () => {
    const row = await create('moniepoint-first');
    assert.equal((await moniepoint(row, { amountKobo: 25000 })).status, 400);
    const pushed = await moniepoint(row, { amountKobo: 12000 });
    assert.equal(pushed.data.attempts[0].amountKobo, 12000);
    assert.equal(pushed.data.remainingKobo, 8000);
    assert.equal((await review(row, 9000)).status, 201, 'a review part may take over the live Moniepoint request');
    const fresh = await create('moniepoint-first-2');
    const live = await moniepoint(fresh, { amountKobo: 12000 });
    assert.equal((await cash(fresh, 8000)).data.status, 'awaiting');
    assert.equal((await cash(fresh, 8001, 'too-much')).status, 201, 'cash can still replace a live Moniepoint request');
    const after = await get(fresh.id);
    assert.equal(after.paidKobo, 16001);
    assert.equal(after.heldKobo, 0, 'the replaced request no longer holds money');
    assert.equal((await cash(fresh, 4000 + 100000, 'over')).status, 400);
    assert.equal(live.status, 201);
  });

  it('completes cash + transfer once the reviewer approves the transfer part', async () => {
    const row = await create('cash-review');
    await cash(row, 6000);
    const sent = await review(row, 14000, { method: 'Card', reference: 'POS-1' });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(sent.data.status, 'payment_review');
    assert.equal(sent.data.canSubmitForReview, false);
    assert.equal(sent.data.receipt.status, 'payment_review');
    assert.deepEqual(sent.data.receipt.payments.map(p => [p.method, p.amount, p.status ?? null]), [['Cash', 6000, null], ['Card', 14000, 'under_review']]);
    assert.equal(sent.data.paymentReview.submissions[0].amountKobo, 14000);
    assert.equal((await api(`/checkouts/${row.id}/cancel`, {})).status, 409);
    assert.deepEqual(await stock(), { current: 10, reserved: 2 });
    assert.equal(await decide(row.id, 'approve'), 1);
    const done = await get(row.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.paymentReview.state, 'approved');
    const record = await sale('cash-review');
    assert.equal(record.payment_type, 'Mixed');
    assert.deepEqual(record.payments.map(p => [p.method, p.amount, p.reference ?? null]), [['Cash', 60, null], ['POS', 140, 'POS-1']]);
    assert.equal(record.payments[1].confirmed_by_name, 'Reviewer');
    assert.deepEqual(await stock(), { current: 8, reserved: 0 });
  });

  it('approves a sale whose stock was held while another sale, since completed, held the same batch', async () => {
    const line = qty => ({ lines: [{ productId: String(product), qty, saleUnit: 'Units', discount: 0 }] });
    const first = await create('held-first', line(5.6));
    const second = await create('held-second', line(4.4));
    assert.equal((await review(first, 56000)).status, 201);
    assert.equal((await review(second, 44000)).status, 201);
    assert.deepEqual(await stock(), { current: 10, reserved: 10 });
    await decide(first.id, 'approve');
    assert.deepEqual(await stock(), { current: 4.4, reserved: 4.4 });
    await decide(second.id, 'approve');
    const raw = await db.model('PosCheckout').findById(second.id).lean();
    assert.equal(raw.payment_review.error, undefined);
    assert.equal(raw.status, 'completed');
    assert.deepEqual(await stock(), { current: 0, reserved: 0 });
    const held = await db.collection('products').findOne({ _id: product });
    assert.deepEqual(held.reserved_batches, { [Buffer.from('001').toString('hex')]: 0 });
  });

  it('reopens only the rejected part and keeps the cash already taken', async () => {
    const row = await create('reject-part');
    await cash(row, 6000);
    const sent = await review(row, 14000);
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(await decide(row.id, 'reject', 'No transfer found'), 1);
    const rejected = await get(row.id);
    assert.equal(rejected.status, 'payment_review');
    assert.equal(rejected.paymentReview.state, 'rejected');
    assert.equal(rejected.paidKobo, 6000);
    assert.equal(rejected.remainingKobo, 14000);
    assert.deepEqual(rejected.parts.map(p => [p.method, p.status]), [['Cash', 'confirmed'], ['Transfer', 'rejected']]);
    assert.equal(rejected.canConfirmReceived, true);
    assert.equal((await db.db.collection('pos_live_notices').findOne({ kind: 'payment-review-rejected' }))?.message, 'No transfer found');
    // The customer pays the rest in cash: one method, so the sale is Cash, not Mixed.
    assert.equal((await cash(row, 14000)).data.status, 'completed');
    const record = await sale('reject-part');
    assert.equal(record.payment_type, 'Cash');
    assert.deepEqual(record.payments.map(p => p.amount), [60, 140]);
  });

  it('lists the cash taken as cash to give back when a reviewer cancels the split sale', async () => {
    const row = await create('cancel-split');
    await cash(row, 6000);
    await review(row, 14000);
    assert.equal(await decide(row.id, 'cancel', 'Customer brought the goods back'), 1);
    const cancelled = await get(row.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(await db.model('Sale').countDocuments(), 0);
    assert.deepEqual(await stock(), { current: 10, reserved: 0 });
    const [record] = await db.db.collection('pos_cash_to_give_back').find().toArray();
    assert.equal(record.amount_kobo, 6000);
    assert.equal(record.client_sale_id, 'cancel-split');
    assert.equal(record.customer_name, 'Buyer');
    assert.equal(record.cashier_name, 'Cashier');
    assert.equal(record.reason, 'Customer brought the goods back');
    assert.equal(record.status, 'open');
    assert.deepEqual(record.parts.map(p => [p.method, p.amount_kobo]), [['Cash', 6000]]);
    // A review-only sale cancelled by a reviewer has nothing to give back.
    const plain = await create('cancel-plain');
    await review(plain, 20000);
    await decide(plain.id, 'cancel', 'Never paid');
    assert.equal(await db.db.collection('pos_cash_to_give_back').countDocuments(), 1);
  });

  describe('overpayment (specs/pos-overpayment.md)', () => {
    const records = () => db.db.collection('pos_cash_to_give_back').find().sort({ created_at: 1 }).toArray();

    it('accepts a transfer over what is still to pay, counts only what is owed and lists the extra once approved', async () => {
      const row = await create('overpaid');
      await cash(row, 6000);
      // ₦140 still to pay; the customer sent a round ₦150.
      const sent = await review(row, 15000, { method: 'Card', reference: 'POS-9' });
      assert.equal(sent.status, 201, JSON.stringify(sent.data));
      assert.equal(sent.data.status, 'payment_review');
      assert.equal(sent.data.dueKobo, 20000, 'the sale is not made bigger');
      assert.equal(sent.data.remainingKobo, 0);
      assert.equal(sent.data.heldKobo, 14000, 'only what was owed counts');
      const part = sent.data.parts.find(p => p.channel === 'review');
      assert.deepEqual([part.amountKobo, part.overpaidKobo], [14000, 1000]);
      assert.deepEqual([sent.data.paymentReview.submissions[0].amountKobo, sent.data.paymentReview.submissions[0].overpaidKobo], [14000, 1000]);
      assert.deepEqual(sent.data.receipt.payments.map(p => [p.method, p.amount, p.overpaid ?? null]), [['Cash', 6000, null], ['Card', 14000, 1000]]);
      const event = await db.db.collection('crm_event_outbox').findOne({ type: 'pos.payment_review.submitted.v1', 'payload.checkout_id': row.id });
      assert.deepEqual([event.payload.amount_kobo, event.payload.overpaid_kobo], [14000, 1000]);
      assert.equal((await records()).length, 0, 'nothing to give back before approval');

      assert.equal(await decide(row.id, 'approve'), 1);
      assert.equal((await get(row.id)).status, 'completed');
      const record = await sale('overpaid');
      assert.equal(record.payment_type, 'Mixed', 'payment_type is unchanged by the overpayment');
      assert.equal(record.amount_paid, 200);
      assert.deepEqual(record.payments.map(p => [p.method, p.amount]), [['Cash', 60], ['POS', 140]]);
      const [extra] = await records();
      assert.equal(extra.origin, 'overpaid');
      assert.equal(extra.amount_kobo, 1000);
      assert.equal(extra.status, 'open');
      assert.equal(extra.customer_name, 'Buyer');
      assert.equal(extra.approved_by_name, 'Reviewer');
      assert.deepEqual(extra.parts.map(p => [p.method, p.amount_kobo, p.sent_kobo, p.reference]), [['Card', 1000, 15000, 'POS-9']]);
      // The till's transaction row shows no money to give back for a completed sale.
      assert.equal(await db.model('Sale').countDocuments(), 1);
    });

    it('refuses more than ₦1,000 over, and any amount once nothing is left', async () => {
      const row = await create('overpaid-cap');
      await cash(row, 6000);
      const refused = await review(row, 14000 + 100001);
      assert.equal(refused.status, 400);
      assert.match(refused.data.message, /more than ₦1,000\.00 over the ₦140\.00 still to pay/);
      assert.equal((await review(row, 14000 + 100000, { n: 2 })).status, 201, 'exactly ₦1,000 over is fine');
      assert.equal((await review(row, 500, { n: 3 })).status, 400, 'nothing is left to pay');
      // Cash has the same limit; Moniepoint charges the exact amount.
      const other = await create('overpaid-cash');
      const tooMuch = await cash(other, 20000 + 100001);
      assert.equal(tooMuch.status, 400);
      assert.match(tooMuch.data.message, /more than ₦1,000\.00 over the ₦200\.00 still to pay/);
      assert.equal((await moniepoint(other, { amountKobo: 20001 })).status, 400);
    });

    it('takes cash a little over: the sale counts what was owed and the extra is listed at once, once', async () => {
      const row = await create('overpaid-cash-sale');
      const paid = await cash(row, 20500, 'cash-once');
      assert.equal(paid.status, 201, JSON.stringify(paid.data));
      assert.equal(paid.data.status, 'completed');
      assert.deepEqual(paid.data.parts.map(p => [p.method, p.amountKobo, p.overpaidKobo]), [['Cash', 20000, 500]]);
      assert.deepEqual(paid.data.receipt.payments.map(p => [p.method, p.amount, p.overpaid]), [['Cash', 20000, 500]]);
      const record = await sale('overpaid-cash-sale');
      assert.deepEqual([record.amount, record.amount_paid, record.payments.map(p => p.amount)], [200, 200, [200]]);
      assert.equal((await cash(row, 20500, 'cash-once')).status, 201, 'a retry changes nothing');
      const [extra, ...others] = await records();
      assert.equal(others.length, 0);
      assert.deepEqual([extra.origin, extra.amount_kobo, extra.status, extra.approved_by_name], ['overpaid', 500, 'open', null], 'nobody reviewed it');
      assert.deepEqual(extra.parts.map(p => [p.method, p.amount_kobo, p.sent_kobo]), [['Cash', 500, 20500]]);
      assert.ok(extra.parts[0].confirmed_by_name);
    });

    it('drops the overpayment with a rejected part', async () => {
      const row = await create('overpaid-reject');
      await cash(row, 6000);
      await review(row, 14500);
      assert.equal(await decide(row.id, 'reject', 'No transfer found'), 1);
      const rejected = await get(row.id);
      assert.equal(rejected.remainingKobo, 14000);
      assert.equal((await records()).length, 0);
    });

    it('gives the overpayment back with the rest, in one record, when the sale is cancelled', async () => {
      const row = await create('overpaid-cancel');
      await cash(row, 6000);
      const first = await review(row, 4000, { n: 'a' });
      const second = await review(row, 11000, { n: 'b' });
      assert.equal(second.status, 201, JSON.stringify(second.data));
      const overpaidSubmission = second.data.paymentReview.submissions.find(s => s.overpaidKobo === 1000);
      assert.ok(overpaidSubmission && first.status === 201);
      assert.equal(await decide(row.id, 'approve', 'Seen', overpaidSubmission.id), 1);
      assert.equal((await get(row.id)).status, 'payment_review', 'the other part is still with the reviewers');
      assert.deepEqual((await records()).map(r => [r.origin, r.amount_kobo]), [['overpaid', 1000]]);
      assert.equal(await decide(row.id, 'cancel', 'Customer brought the goods back'), 1);
      const all = await records();
      assert.equal(all.length, 1);
      assert.equal(all[0].origin, 'cancelled');
      assert.equal(all[0].amount_kobo, 6000 + 11000, 'everything taken goes back, the overpayment included');
      assert.deepEqual(all[0].parts.map(p => [p.method, p.amount_kobo]), [['Cash', 6000], ['Transfer', 11000]]);
    });
  });

  it('lets a reviewer approve a part while the cashier is still collecting, and stops the cashier cancelling', async () => {
    const row = await create('review-first');
    const sent = await review(row, 5000);
    assert.equal(sent.data.status, 'awaiting');
    assert.equal(sent.data.remainingKobo, 15000);
    assert.deepEqual((await api('/checkouts?paymentReview=open')).data.data.map(c => c.id), [row.id]);
    assert.equal((await api(`/checkouts/${row.id}/cancel`, {})).status, 409);
    assert.equal(await decide(row.id, 'approve'), 1);
    const approved = await get(row.id);
    assert.equal(approved.status, 'awaiting');
    assert.equal(approved.paidKobo, 5000);
    assert.equal((await api(`/checkouts/${row.id}/cancel`, {})).status, 409);
    assert.equal((await cash(row, 15000)).data.status, 'completed');
    assert.equal((await sale('review-first')).payment_type, 'Mixed');
  });

  it('sends two review parts at once and decides each on its own', async () => {
    const row = await create('two-reviews');
    await review(row, 8000, { method: 'Transfer', n: 1 });
    const both = await review(row, 12000, { method: 'Card', n: 2 });
    assert.equal(both.data.status, 'payment_review');
    const [first, second] = both.data.paymentReview.submissions;
    assert.equal(await decide(row.id, 'approve', undefined, first.id), 1);
    let now = await get(row.id);
    assert.equal(now.status, 'payment_review');
    assert.equal(now.paymentReview.state, 'waiting');
    assert.equal(await decide(row.id, 'approve', undefined, second.id), 1);
    now = await get(row.id);
    assert.equal(now.status, 'completed');
    assert.equal((await sale('two-reviews')).payment_type, 'Mixed');
  });

  it('records a one-method sale exactly as before', async () => {
    const row = await create('single');
    const done = await api(`/checkouts/${row.id}/confirm-received`, { amountKobo: 20000, actualMethod: 'Cash', account: 'Drawer', reason: 'Cash', confirmed: true });
    assert.equal(done.data.status, 'completed');
    assert.equal(done.data.receipt.receiptPayment.provider, 'manual');
    assert.equal(done.data.receipt.receiptPayment.account, 'Drawer');
    assert.deepEqual(done.data.receipt.payments, [{ method: 'Cash', amount: 20000 }]);
    const record = await sale('single');
    assert.equal(record.payment_type, 'Cash');
    assert.equal(record.payments.length, 1);
  });

  it('splits the upfront part of a partial-credit sale', async () => {
    const row = await create('partial-split', { paymentMode: 'partial_credit', upfrontKobo: 8000, dueDate: '2099-01-01' });
    assert.equal(row.remainingKobo, 8000);
    assert.equal((await cash(row, 9000 + 100000)).status, 400);
    await cash(row, 3000);
    await review(row, 5000);
    await decide(row.id, 'approve');
    const record = await sale('partial-split');
    assert.equal(record.payment_type, 'Mixed');
    assert.equal(record.payment_mode, 'Partial Credit');
    assert.equal(record.amount_paid, 80);
    assert.deepEqual(record.payments.map(p => [p.method, p.amount]), [['Cash', 30], ['Transfer', 50]]);
    assert.equal((await db.model('CreditRecord').findById(record.credit_record)).amount_owed, 120);
    const done = await get(row.id);
    assert.deepEqual(done.receipt.payments.map(p => [p.method, p.amount]), [['Cash', 3000], ['Transfer', 5000], ['Credit', 12000]]);
  });

  it('splits a credit repayment and lowers the credit by the total', async () => {
    await create('owing', { paymentMode: 'full_credit', dueDate: '2099-01-01' });
    const credit = await db.model('CreditRecord').findOne();
    const collection = await api('/credit-collections', { clientSaleId: 'repay-split', customerId: String(customer), creditId: String(credit._id), amountKobo: 10000 });
    assert.equal(collection.status, 201);
    await cash(collection.data, 4000);
    await review(collection.data, 6000);
    await decide(collection.data.id, 'approve');
    const current = await db.model('CreditRecord').findById(credit._id);
    assert.equal(current.amount_owed, 100);
    assert.deepEqual(current.payments.map(p => [p.method, p.amount, p.balance_after]), [['Cash', 40, 160], ['Transfer', 60, 100]]);
    assert.equal((await get(collection.data.id)).status, 'completed');
    assert.equal(await db.model('Sale').countDocuments(), 1);
  });

  describe('a balance not collected by the end of the day', () => {
    const DAY = 86_400_000;
    const credits = () => db.model('CreditRecord').find().lean();
    // Moves everything that happened on the checkout back by whole days, as if the till closed and nobody came back.
    async function age(id, days = 1) {
      const row = await db.collection('pos_checkouts').findOne({ _id: new Types.ObjectId(id) });
      const back = value => value && new Date(+new Date(value) - days * DAY);
      await db.collection('pos_checkouts').updateOne({ _id: row._id }, { $set: { createdAt: back(row.createdAt),
        parts: (row.parts || []).map(p => ({ ...p, ...(p.confirmed_at ? { confirmed_at: back(p.confirmed_at) } : {}) })),
        ...(row.payment_review ? { 'payment_review.submissions': row.payment_review.submissions.map(s => ({ ...s, submitted_at: back(s.submitted_at),
          ...(s.decided_at ? { decided_at: back(s.decided_at) } : {}) })) } : {}) } });
      await db.collection('pos_payment_attempts').updateMany({ checkout: row._id }, [{ $set: { createdAt: { $subtract: ['$createdAt', days * DAY] } } }]);
    }
    const lagosDay = (at = Date.now()) => new Date(+at + 3_600_000).toISOString().slice(0, 10);
    beforeEach(() => { process.env.POS_DAY_END_CREDIT_FROM = lagosDay(Date.now() - 5 * DAY); });
    after(() => { delete process.env.POS_DAY_END_CREDIT_FROM; });

    it('records the sale as partial credit, with the customer owing the rest', async () => {
      const row = await create('short-transfer');
      await review(row, 19000);
      await decide(row.id, 'approve');
      await age(row.id);
      await service.tick();
      const done = await get(row.id);
      assert.deepEqual([done.status, done.paymentMode, done.totalKobo, done.dueKobo, done.creditKobo], ['completed', 'partial_credit', 20000, 19000, 1000]);
      const record = await sale('short-transfer');
      assert.deepEqual([record.payment_mode, record.amount, record.amount_paid, record.status, record.payment_type], ['Partial Credit', 200, 190, 'Pending', 'Transfer']);
      assert.equal(lagosDay(record.date), lagosDay(Date.now() - DAY), 'the sale keeps the day it was made');
      const [credit, ...others] = await credits();
      assert.equal(others.length, 0);
      assert.deepEqual([String(credit.customer), credit.amount_owed, credit.original_amount, credit.status, String(credit.sale)], [String(customer), 10, 10, 'Pending', String(record._id)]);
      assert.equal(credit.due_date.toISOString(), new Date(lagosDay() + 'T23:59:59+01:00').toISOString());
      assert.deepEqual(await stock(), { current: 8, reserved: 0 });
      assert.deepEqual(done.receipt.payments.map(p => [p.method, p.amount]), [['Transfer', 19000], ['Credit', 1000]]);
      await service.tick();
      assert.equal((await credits()).length, 1, 'once only');
    });

    // Each stays open, with its stock held and no debt recorded.
    const left = [
      ['the day is not over', async row => { await cash(row, 15000); }],
      ['nothing was paid', async row => { await age(row.id); }],
      ['part is still with the reviewers', async row => { await cash(row, 5000); await review(row, 10000); await age(row.id); }],
      ['a Moniepoint request may still be paid', async row => { await cash(row, 5000); await moniepoint(row); await age(row.id); }],
      ['a reviewer decided a part today, so the cashier has today to collect', async row => { await review(row, 19000); await age(row.id); await decide(row.id, 'approve'); }],
      ['the sale is from before the rule started', async row => { await cash(row, 15000); await age(row.id, 6); }],
      ['the rule is switched off', async row => { await cash(row, 15000); await age(row.id); process.env.POS_DAY_END_CREDIT_FROM = 'off'; }],
      ['it was made before 29 December 2026, when the rule began', async row => { delete process.env.POS_DAY_END_CREDIT_FROM; await cash(row, 15000);
        await age(row.id, Math.floor((Date.now() - Date.parse('2026-12-28T12:00:00+01:00')) / DAY) + 1); }],
    ];
    for (const [why, arrange] of left) it(`leaves the sale open when ${why}`, async () => {
      const row = await create('left-open');
      await arrange(row);
      await service.tick();
      assert.equal((await get(row.id)).status, 'awaiting');
      assert.equal((await credits()).length, 0);
      assert.deepEqual(await stock(), { current: 10, reserved: 2 });
    });

    it('records the balance when the rest was rejected and never sent again', async () => {
      const row = await create('rest-rejected');
      await cash(row, 15000); await review(row, 5000); await decide(row.id, 'reject');
      await age(row.id);
      await service.tick();
      assert.equal((await get(row.id)).status, 'completed');
      assert.equal((await credits())[0].amount_owed, 50);
    });

    it('adds an uncollected upfront balance to the credit already agreed, and keeps its due date', async () => {
      const dueDate = lagosDay(Date.now() + 7 * DAY);
      const row = await create('short-upfront', { paymentMode: 'partial_credit', upfrontKobo: 12000, dueDate });
      await cash(row, 10000);
      await age(row.id);
      await service.tick();
      const [credit] = await credits();
      assert.deepEqual([credit.amount_owed, credit.due_date.toISOString()], [100, new Date(dueDate + 'T23:59:59+01:00').toISOString()]);
      assert.equal((await sale('short-upfront')).amount_paid, 100);
    });
  });

  describe('a repayment sent for a little more (specs/pos-overpayment.md)', () => {
    const owe = async () => { await create('owing', { paymentMode: 'full_credit', dueDate: '2099-01-01' }); return db.model('CreditRecord').findOne(); };
    const repay = async (credit, amountKobo) => {
      const r = await api('/credit-collections', { clientSaleId: 'repay-over', customerId: String(customer), creditId: String(credit._id), amountKobo });
      assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data;
    };
    const extras = () => db.db.collection('pos_cash_to_give_back').find().toArray();

    it('clears the debt and lists the extra as overpaid', async () => {
      const credit = await owe(), row = await repay(credit, 20000);
      assert.equal((await review(row, 25000)).status, 201);
      await decide(row.id, 'approve');
      const after = await db.model('CreditRecord').findById(credit._id);
      assert.deepEqual([after.amount_owed, after.status, after.payments.map(p => p.amount)], [0, 'Clear', [200]]);
      const [extra] = await extras();
      assert.deepEqual([extra.kind, extra.origin, extra.amount_kobo, extra.parts[0].sent_kobo], ['repayment', 'overpaid', 5000, 25000]);
    });

    it('puts the extra on the rest of the debt before calling any of it overpaid', async () => {
      const credit = await owe(), row = await repay(credit, 5000);
      await review(row, 8000);
      await decide(row.id, 'approve');
      const after = await db.model('CreditRecord').findById(credit._id);
      assert.deepEqual([after.amount_owed, after.payments.map(p => [p.amount, p.balance_after])], [120, [[80, 120]]]);
      const done = await get(row.id);
      assert.deepEqual([done.status, done.totalKobo, done.dueKobo, done.receipt.payments.map(p => [p.amount, p.overpaid ?? 0])], ['completed', 8000, 8000, [[8000, 0]]]);
      assert.deepEqual(await extras(), []);
      const [submission] = (await db.model('PosCheckout').findById(row.id).lean()).payment_review.submissions;
      assert.deepEqual([submission.amount_kobo, submission.overpaid_kobo ?? 0], [8000, 0], 'the CRM shows it all counted');
    });

    it('splits the extra when it is more than the rest of the debt', async () => {
      const credit = await owe(), row = await repay(credit, 19000);
      await review(row, 25000);
      await decide(row.id, 'approve');
      assert.equal((await db.model('CreditRecord').findById(credit._id)).amount_owed, 0);
      assert.deepEqual((await extras()).map(e => [e.amount_kobo, e.parts[0].sent_kobo]), [[5000, 25000]]);
    });

    it('takes a round cash figure for a debt with kobo in it', async () => {
      const credit = await owe();
      await db.db.collection('creditrecords').updateOne({ _id: credit._id }, { $set: { amount_owed: 193.3 } });
      const row = await repay(credit, 19330);
      const paid = await cash(row, 20000);
      assert.equal(paid.status, 201, JSON.stringify(paid.data));
      const after = await db.model('CreditRecord').findById(credit._id);
      assert.deepEqual([after.amount_owed, after.status, after.payments.map(p => p.amount)], [0, 'Clear', [193.3]]);
      assert.deepEqual((await extras()).map(e => [e.kind, e.amount_kobo, e.parts[0].sent_kobo]), [['repayment', 670, 20000]]);
    });

    it('puts extra cash on the rest of the debt first', async () => {
      const credit = await owe(), row = await repay(credit, 5000);
      const paid = await cash(row, 8000);
      assert.deepEqual([paid.data.status, paid.data.dueKobo, paid.data.parts.map(p => [p.amountKobo, p.overpaidKobo])], ['completed', 8000, [[8000, 0]]]);
      const after = await db.model('CreditRecord').findById(credit._id);
      assert.deepEqual([after.amount_owed, after.payments.map(p => [p.amount, p.balance_after])], [120, [[80, 120]]]);
      assert.deepEqual(await extras(), []);
    });

    it('changes nothing when the payment is rejected, or is over by more than the limit', async () => {
      const credit = await owe(), row = await repay(credit, 5000);
      assert.equal((await review(row, 105001)).status, 400);
      await review(row, 8000);
      await decide(row.id, 'reject');
      const open = await get(row.id);
      assert.deepEqual([open.dueKobo, open.remainingKobo], [5000, 5000]);
      assert.equal((await db.model('CreditRecord').findById(credit._id)).amount_owed, 200);
      assert.deepEqual(await extras(), []);
    });
  });

  describe('an archived credit (still owed, but closed to payments until the CRM restores it)', () => {
    const owe = async () => { await create('owing', { paymentMode: 'full_credit', dueDate: '2099-01-01' }); return db.model('CreditRecord').findOne(); };
    const archive = (credit, archived_at = new Date()) => db.db.collection('creditrecords').updateOne({ _id: credit._id }, { $set: { archived_at } });
    const collect = (credit, clientSaleId) => api('/credit-collections', { clientSaleId, customerId: String(customer), creditId: String(credit._id), amountKobo: 5000 });

    it('is not offered for repayment, only its total, until it is restored', async () => {
      const credit = await owe();
      assert.deepEqual([(await api(`/customers/${customer}/credits`)).data].map(r => [r.data.length, r.archivedKobo]), [[1, 0]]);
      await archive(credit);
      assert.deepEqual((await api(`/customers/${customer}/credits`)).data, { data: [], archivedKobo: 20000 });
      const refused = await collect(credit, 'repay-archived');
      assert.equal(refused.status, 400); assert.match(JSON.stringify(refused.data), /archived/);
      await archive(credit, null);
      assert.equal((await collect(credit, 'repay-restored')).status, 201);
    });

    it('takes no payment when it is archived after the repayment was started', async () => {
      const credit = await owe(), row = (await collect(credit, 'repay-midway')).data;
      await archive(credit);
      const paid = await cash(row, 5000);
      assert.equal(paid.status, 409); assert.match(JSON.stringify(paid.data), /archived/);
      const after = await db.model('CreditRecord').findById(credit._id);
      assert.deepEqual([after.amount_owed, after.payments.length], [200, 0]);
      await archive(credit, null);
      assert.equal((await cash(await get(row.id), 5000)).status, 201);
      assert.equal((await db.model('CreditRecord').findById(credit._id)).amount_owed, 150);
    });

    it('still lets the customer buy on credit', async () => {
      await archive(await owe());
      await create('owing-again', { paymentMode: 'full_credit', dueDate: '2099-01-01' });
      const { data } = await api(`/customers/${customer}/credits`);
      assert.deepEqual([data.data.map(c => c.amountKobo), data.archivedKobo], [[20000], 20000]);
    });
  });

  describe('unfinished checkouts', () => {
    it('lets a manager cancel a checkout the customer left after paying cash, and only once', async () => {
      const row = await create('left-after-cash');
      await cash(row, 6000);
      assert.equal((await api(`/checkouts/${row.id}/cancel`, {})).status, 409, 'the cashier still cannot cancel');
      assert.equal((await api(`/checkouts/${row.id}/abandon`, { reason: 'Left' })).status, 403, 'nor use the manager cancel');
      const before = (await api(`/transactions/${encodeURIComponent(row.clientSaleId)}`)).data;
      assert.deepEqual([before.status, before.payment.paidKobo, before.payment.dueKobo, before.payment.cancelled], ['awaiting', 6000, row.dueKobo, null], 'the till list shows it part paid');
      const listed = (await asManager('/checkouts?unfinished=1')).data.data;
      assert.deepEqual(listed.map(c => [c.id, c.paidKobo, c.unfinished.stale, c.unfinished.canCancel]), [[row.id, 6000, false, true]]);
      assert.equal((await api('/checkouts?unfinished=1')).data.data[0].unfinished.canCancel, false, 'the cashier sees it but cannot cancel it');
      assert.equal((await asManager(`/checkouts/${row.id}/abandon`, { reason: '  ' })).status, 400, 'a reason is required');
      const cancelled = await asManager(`/checkouts/${row.id}/abandon`, { reason: 'Customer left without paying the rest' });
      assert.equal(cancelled.status, 201, JSON.stringify(cancelled.data));
      assert.equal(cancelled.data.status, 'cancelled');
      assert.deepEqual(await stock(), { current: 10, reserved: 0 });
      assert.equal(await db.model('Sale').countDocuments(), 0);
      const [record] = await db.db.collection('pos_cash_to_give_back').find().toArray();
      assert.deepEqual([record.amount_kobo, record.cancelled_by_name, record.reason, record.status], [6000, 'Manager', 'Customer left without paying the rest', 'open']);
      const shown = (await api(`/transactions/${encodeURIComponent(row.clientSaleId)}`)).data;
      assert.deepEqual([shown.status, shown.checkoutId, shown.payment.cancelled, shown.payment.giveBackKobo],
        ['cancelled', null, { byName: 'Manager', reason: 'Customer left without paying the rest' }, 6000], 'the till list shows who cancelled, why and what is owed back');
      assert.deepEqual(record.parts.map(p => [p.method, p.amount_kobo]), [['Cash', 6000]]);
      assert.equal((await db.db.collection('pos_live_notices').findOne({ kind: 'payment-review-cancelled' }))?.message, 'Customer left without paying the rest');
      const [audit] = await db.db.collection('auditlogs').find().toArray();
      assert.deepEqual([audit.action, audit.user_name, String(audit.hub)], ['POS_CHECKOUT_CANCELLED', 'Manager', String(hub)]);
      assert.match(audit.details, /Customer left without paying the rest/);
      // Cancelling again changes nothing.
      assert.equal((await asManager(`/checkouts/${row.id}/abandon`, { reason: 'Again' })).status, 201);
      assert.equal(await crmCancel(row.id), 0);
      assert.equal(await db.db.collection('pos_cash_to_give_back').countDocuments(), 1);
      assert.equal(await db.db.collection('auditlogs').countDocuments(), 1);
      assert.deepEqual((await asManager('/checkouts?unfinished=1')).data.data, []);
    });

    it('cancels from the CRM through the worker, including a part still under review', async () => {
      const row = await create('crm-cancel');
      await cash(row, 6000);
      await review(row, 5000);
      assert.equal(await crmCancel(row.id, 'Customer gone'), 1);
      const cancelled = await get(row.id);
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.paymentReview.state, 'cancelled');
      assert.equal(cancelled.paymentReview.submissions[0].decision, 'cancelled');
      assert.deepEqual(cancelled.parts.map(p => [p.method, p.status]), [['Cash', 'confirmed'], ['Transfer', 'cancelled']]);
      const raw = await db.model('PosCheckout').findById(row.id).lean();
      assert.equal(raw.abandon_request, undefined);
      assert.deepEqual([raw.abandoned.by_name, raw.abandoned.source], ['Reviewer', 'crm']);
      const [record] = await db.db.collection('pos_cash_to_give_back').find().toArray();
      assert.equal(record.amount_kobo, 6000, 'only the money taken, not the part that was under review');
      assert.deepEqual(await stock(), { current: 10, reserved: 0 });
    });

    it('refuses while a Moniepoint request is live, and warns once money has waited 30 minutes', async () => {
      const row = await create('live-moniepoint');
      await cash(row, 5000);
      assert.equal((await moniepoint(row)).status, 201);
      const refused = await asManager(`/checkouts/${row.id}/abandon`, { reason: 'Left' });
      assert.equal(refused.status, 409);
      assert.match(refused.data.message, /Moniepoint payment is still in progress/);
      assert.equal(await crmCancel(row.id), 1);
      const raw = await db.model('PosCheckout').findById(row.id).lean();
      assert.equal(raw.status, 'awaiting');
      assert.equal(raw.abandon_request, undefined);
      assert.match(raw.abandon_error, /Moniepoint payment is still in progress/);
      await db.collection('pos_checkouts').updateOne({ _id: raw._id }, { $set: { createdAt: new Date(Date.now() - 31 * 60_000) } });
      const [listed] = (await asManager('/checkouts?unfinished=1')).data.data;
      assert.deepEqual([listed.unfinished.stale, listed.unfinished.moniepointLive, listed.unfinished.canCancel], [true, true, false]);
      assert.deepEqual(await stock(), { current: 10, reserved: 2 }, 'the stock stays held');
    });
  });
});
