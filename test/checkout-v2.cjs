// Build first. Real Nest routes, MongoDB transactions and local HTTP provider simulations.
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

describe('customer checkout and payment recovery', () => {
  let replica, app, db, service, base, provider, providerBase, token, managerToken;
  const hub = new Types.ObjectId(), cashier = new Types.ObjectId(), manager = new Types.ObjectId(), customer = new Types.ObjectId(), product = new Types.ObjectId();
  const requests = new Map();
  let nextBehavior = 'normal', pushCalls = 0, squadPushCalls = 0;
  const lookups = [];
  const actor = { sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'till-1' };
  const draft = (id, overrides = {}) => ({ clientSaleId: id, customerId: String(customer), paymentMode: 'full_payment',
    lines: [{ productId: String(product), qty: 2, saleUnit: 'Units', discount: 0 }], ...overrides });

  async function api(path, body, auth = token) {
    const response = await fetch(base + '/pos' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  async function create(id, overrides) { const response = await api('/checkouts', draft(id, overrides)); assert.equal(response.status, 201, JSON.stringify(response.data)); return response.data; }
  async function attempt(row, id = 'attempt-1', providerName = 'moniepoint', extra = {}) {
    const response = await api(`/checkouts/${row.id}/payment-attempts`, { clientAttemptId: id, provider: providerName, method: 'transfer', ...extra });
    assert.equal(response.status, 201, JSON.stringify(response.data)); return response.data;
  }
  async function manual(row, extra = {}, auth = token) {
    return api(`/checkouts/${row.id}/confirm-received`, { amountKobo: row.dueKobo, actualMethod: 'Cash', account: 'Cash drawer',
      reason: 'Checked bank receipt', confirmed: true, ...extra }, auth);
  }
  // Card, transfer and other payments go to payment review (docs/payment-review.md).
  async function review(row, fields = {}, photo, auth = token) {
    const form = new FormData();
    const values = { clientSubmissionId: 'submission-' + row.id, method: 'Transfer', amountKobo: String(row.dueKobo), reference: 'bank-ref-1', ...fields };
    for (const [key, value] of Object.entries(values)) if (value !== undefined) form.append(key, String(value));
    if (photo) form.append('photo', new Blob([photo.bytes], { type: photo.type || 'image/jpeg' }), 'receipt.jpg');
    const response = await fetch(base + '/pos/checkouts/' + row.id + '/payment-review', { method: 'POST', headers: { Authorization: `Bearer ${auth}` }, body: form });
    return { status: response.status, data: await response.json() };
  }
  // What the CRM writes when a reviewer decides, then one worker tick to apply it.
  async function decide(id, action, reason = 'Checked the bank', by = new Types.ObjectId()) {
    const row = await db.model('PosCheckout').findById(id).lean();
    const submission = row.payment_review.submissions.at(-1);
    const result = await db.collection('pos_checkouts').updateOne({ _id: row._id, status: 'payment_review', 'payment_review.state': 'waiting',
      'payment_review.submissions': { $elemMatch: { id: submission.id, decision: { $exists: false } } } },
    { $set: { 'payment_review.state': 'deciding', 'payment_review.decision': { action, submission_id: submission.id, reason, by, by_name: 'Reviewer', at: new Date() } } });
    await service.tick();
    return result.modifiedCount;
  }
  const stock = async () => { const item = await db.model('Product').findById(product).lean(); return { current: item.current_stock, reserved: item.reserved_stock || 0 }; };
  async function webhook(attemptRow, overrides = {}, signatureValid = true) {
    const reference = attemptRow.reference;
    const received = requests.get(reference);
    if (received) received.paid = true;
    const body = { eventId: `body-${reference}`, eventType: received?.actualPaymentMethod === 'CARD_PURCHASE' ? 'V1_POS_PURCHASE_TRANSACTION' : 'V1_POS_TRANSFER_TRANSACTION',
      data: { businessId: 100, businessOwnerId: 101, terminalSerial: 'SERIAL-1', amount: attemptRow.payableKobo,
        merchantReference: reference, transactionReference: `txn-${reference}`, transactionType: 'POS_TRANSFER',
        transactionStatus: 'COMPLETED', responseCode: '20000', ...overrides } };
    const raw = JSON.stringify(body), id = `event-${body.data.transactionReference}`, timestamp = String(Date.now());
    const signature = crypto.createHmac('sha256', 'test-webhook-secret').update(`${id}__${timestamp}__${raw}`).digest('base64');
    const response = await fetch(base + '/pos/webhooks/moniepoint/lagos', { method: 'POST', body: raw,
      headers: { 'Content-Type': 'application/json', 'moniepoint-webhook-id': id, 'moniepoint-webhook-timestamp': timestamp,
        'moniepoint-webhook-signature': signatureValid ? signature : 'bad' } });
    return response;
  }

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false'; process.env.POS_PAYMENT_RESERVATIONS_ENABLED = 'true';
    process.env.POS_PAYMENT_RECONCILIATION_MODE = 'legacy';
    process.env.MONIEPOINT_ENABLED = 'true'; process.env.MONIEPOINT_TEST_API_KEY = 'test-key'; process.env.MONIEPOINT_TEST_SECRET = 'test-webhook-secret';
    process.env.SQUAD_ENABLED = 'true'; process.env.SQUAD_DVA_APPROVED = 'true'; process.env.SQUAD_CONTRACT_VERIFIED = 'true'; process.env.SQUAD_SECRET_KEY = 'sandbox_test';
    process.env.MONIEPOINT_ACCOUNTS_JSON = JSON.stringify({ lagos: { businessId: '100', businessOwnerId: '101', apiKeyEnv: 'MONIEPOINT_TEST_API_KEY', webhookSecretEnv: 'MONIEPOINT_TEST_SECRET' } });
    process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify({ 'till-1': { hubId: String(hub), accountKey: 'lagos', terminalSerial: 'SERIAL-1' } });
    provider = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const path = new URL(req.url, 'http://localhost').pathname;
      const json = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (path === '/v1/transactions' && req.method === 'POST') {
        assert.equal(req.headers.authorization, 'Bearer test-key');
        const body = JSON.parse(raw); assert.equal(body.paymentMethod, 'ANY'); pushCalls++; requests.set(body.merchantReference, { ...body, paid: false });
        if (nextBehavior === 'early-webhook') {
          nextBehavior = 'normal';
          await webhook({ reference: body.merchantReference, payableKobo: body.amount }); await service.tick();
        }
        if (nextBehavior === 'timeout') { nextBehavior = 'normal'; setTimeout(() => { if (!res.destroyed) json({}, 202); }, 400); return; }
        if (nextBehavior === 'server-error') { nextBehavior = 'normal'; return json({}, 503); }
        if (nextBehavior === 'malformed') { nextBehavior = 'normal'; res.writeHead(502); res.end('not JSON'); return; }
        return json({}, 202);
      }
      if (path.startsWith('/v1/transactions/merchants/')) {
        const ref = decodeURIComponent(path.split('/').pop()), row = requests.get(ref);
        lookups.push(ref);
        if (!row) return json({}, 404);
        return json({ merchantReference: ref, businessOwnerId: 101, terminalSerial: row.terminalSerial,
          processingStatus: row.paid ? 'PROCESSED' : row.cancelled ? 'CANCELLED' : 'PENDING', responseCode: row.paid ? '20000' : null,
          actualAmount: row.paid ? row.amount : null, transactionReference: `txn-${ref}`, actualPaymentMethod: row.actualPaymentMethod || 'POS_TRANSFER' });
      }
      if (path === '/virtual-account/initiate-dynamic-virtual-account') {
        const body = JSON.parse(raw); squadPushCalls++; requests.set(body.transaction_ref, { amount: body.amount, paid: false });
        if (nextBehavior === 'lost-response') { nextBehavior = 'normal'; res.destroy(); return; }
        return json({ success: true, data: { transaction_reference: body.transaction_ref, expected_amount: (body.amount + 100) / 100,
          currency: 'NGN', account_number: '0123456789', bank: 'Test Bank', account_name: 'Lagos Store' } });
      }
      if (path.startsWith('/virtual-account/get-dynamic-virtual-account-transactions/')) {
        const ref = decodeURIComponent(path.split('/').pop()), row = requests.get(ref);
        lookups.push(ref);
        return json({ success: true, data: { rows: row?.paid ? [{ transaction_status: 'SUCCESS', merchant_reference: ref,
          transaction_reference: `squad-txn-${ref}`, amount_received: (row.amount + 100) / 100, currency: 'NGN' }] : [] } });
      }
      return json({ message: 'Simulation endpoint not defined' }, 501);
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve)); providerBase = `http://127.0.0.1:${provider.address().port}`;
    process.env.MONIEPOINT_API_BASE_URL = providerBase; process.env.SQUAD_API_BASE_URL = providerBase;
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('checkout-v2'); process.env.JWT_SECRET = 'local-test-only';
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module'), { CheckoutService } = require('../dist/pos/checkout.service');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); service = app.get(CheckoutService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
    token = app.get(JwtService).sign(actor); managerToken = app.get(JwtService).sign({ ...actor, sub: String(manager), role: 'manager' });
  });
  after(async () => { await app?.close(); await replica?.stop(); if (provider) await new Promise(resolve => provider.close(resolve)); });
  beforeEach(async () => {
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    requests.clear(); lookups.length = 0; pushCalls = 0; squadPushCalls = 0; nextBehavior = 'normal'; process.env.MONIEPOINT_HTTP_TIMEOUT_MS = '1000'; process.env.MONIEPOINT_ENABLED = 'true';
    const cashierRole = await db.model('Role').create({ name: 'cashier' }), managerRole = await db.model('Role').create({ name: 'hub_manager' });
    await db.model('Hub').create({ _id: hub, hub_name: 'Lagos', hub_manager: manager, is_active: true });
    await db.model('User').create([{ _id: cashier, full_name: 'Cashier', email: 'cashier@example.test', hub, role: cashierRole._id }, { _id: manager, full_name: 'Manager', hub, role: managerRole._id }]);
    await db.model('PosDevice').create({ device_id: 'till-1', hub });
    await db.model('Customer').create({ _id: customer, customer_name: 'Buyer', customer_type: 'b2c', customer_location: hub, assigned_agent: cashier, added_by: cashier });
    await db.model('Product').create({ _id: product, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 10, base_selling_price: 100, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: product, type: 'PURCHASE', quantity: 10, unit_price: 100, unit_cost: 50, batch_number: '001', date: new Date() }); });
    await db.collection('pos_payment_rollout').updateOne({ _id: 'reservations-v1' }, { $set: { ready: true } }, { upsert: true });
    await db.db.collection('crm_event_outbox').deleteMany({});
  });

  it('requires a customer from the location and accepts a new name without phone', async () => {
    assert.equal((await api('/checkouts', draft('missing', { customerId: undefined }))).status, 400);
    const response = await api('/customers', { name: 'Name only' }); assert.equal(response.status, 201); assert.equal(response.data.data.phone, undefined);
    const foreign = await db.model('Customer').create({ customer_name: 'Elsewhere', customer_type: 'b2c', customer_location: new Types.ObjectId(), assigned_agent: cashier, added_by: cashier });
    assert.equal((await api('/checkouts', draft('foreign', { customerId: String(foreign._id) }))).status, 400);
    assert.equal(await db.model('Sale').countDocuments(), 0);
  });
  it('traces a pending Moniepoint request and corroborates a late manual payment once', async () => {
    const row = await attempt(await create('late-payment'));
    const original = row.attempts[0];
    const checked = await api('/checkouts/' + row.id + '?refresh=1');
    assert.equal(checked.data.attempts[0].providerReference, 'txn-' + original.reference);
    assert.equal(checked.data.attempts[0].providerPaidAt, undefined);
    assert.equal(pushCalls, 1);
    const submitted = await review(row, { reference: 'txn-' + original.reference });
    assert.equal(submitted.status, 201, JSON.stringify(submitted.data));
    assert.equal(submitted.data.status, 'payment_review');
    assert.equal((await webhook(original, { paidAt: '2026-11-13T14:00:00Z' })).status, 201);
    await service.tick();
    const final = await api('/checkouts/' + row.id);
    assert.equal(final.data.status, 'completed');
    // Moniepoint paying after all settles the review without a reviewer.
    assert.equal(final.data.paymentReview.state, 'approved');
    assert.equal(final.data.paymentReview.submissions[0].decidedByName, 'Moniepoint');
    assert.equal(final.data.attempts[0].providerPaidAt, '2026-11-13T14:00:00.000Z');
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.equal((await db.model('Product').findById(product)).current_stock, 8);
  });

  it('manual completion is atomic and idempotent and uses the database customer name', async () => {
    const row = await create('manual', { customerName: 'Forged' }); assert.equal(row.customerName, 'Buyer');
    const results = await Promise.all([manual(row), manual(row)]); assert.ok(results.every(r => r.status === 201));
    assert.equal(await db.model('Sale').countDocuments(), 1); assert.equal((await db.model('Product').findById(product)).current_stock, 8);
    assert.equal((await db.model('Product').findById(product)).reserved_stock, 0);
    assert.equal(results[0].data.receipt.receiptPayment.confirmationSource, 'manual');
  });
  it('always offers standard checkout and explains missing providers without activation gating', async () => {
    process.env.MONIEPOINT_TERMINALS_JSON = '{}';
    try {
      const options = await api('/checkouts/options');
      assert.equal(options.data.enabled, true);
      assert.match(options.data.methods.find(method => method.id === 'moniepoint').reason, /No Moniepoint terminal/);
      assert.equal(options.data.methods.some(method => method.id === 'squad'), false);
      const row = await create('always-standard');
      assert.equal(row.status, 'awaiting'); assert.equal(row.receipt, null);
      assert.equal(await db.model('Sale').countDocuments(), 0);
      assert.equal((await api('/payments/transfers', { ...draft('blocked-legacy'), provider: 'bachs' })).status, 409);
      assert.equal((await api('/sales', draft('blocked-direct'))).status, 409);
    } finally {
      process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify({ 'till-1': { hubId: String(hub), accountKey: 'lagos', terminalSerial: 'SERIAL-1' } });
    }
  });
  it('keeps Moniepoint on a configured till when another till has no terminal yet', async () => {
    const working = { hubId: String(hub), accountKey: 'lagos', terminalSerial: 'SERIAL-1' };
    process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify({ 'till-1': working, 'till-without-terminal': { hubId: String(hub), accountKey: 'not-set-up', terminalSerial: '' } });
    try {
      const moniepoint = (await api('/checkouts/options')).data.methods.find(method => method.id === 'moniepoint');
      assert.equal(moniepoint.available, true, JSON.stringify(moniepoint));
      assert.equal(moniepoint.reason, null);
    } finally {
      process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify({ 'till-1': working });
    }
  });
  it('shares read-only location receipts across tills without granting payment management', async () => {
    const row = await create('shared-location'); await manual(row);
    const otherCashier = new Types.ObjectId();
    const role = await db.model('Role').findOne({ name: 'cashier' });
    await db.model('User').create({ _id: otherCashier, full_name: 'Other Cashier', role: role._id, hub });
    await db.model('PosDevice').create({ device_id: 'till-2', hub, label: 'Other Till' });
    const jwt = app.get(require('@nestjs/jwt').JwtService);
    const otherToken = jwt.sign({ sub: String(otherCashier), role: 'cashier', hubId: String(hub), deviceId: 'till-2' });
    const page = await api('/transactions', undefined, otherToken);
    assert.equal(page.status, 200, JSON.stringify(page.data)); assert.equal(page.data.data.length, 1);
    const detail = await api('/transactions/shared-location', undefined, otherToken);
    assert.equal(detail.data.actions.printReceipt, true); assert.equal(detail.data.actions.refund, false);
    assert.equal(detail.data.receipt.id, 'shared-location'); assert.equal(detail.data.locationId, String(hub));
    assert.equal(detail.data.receipt.origin.deviceLabel, undefined);
    assert.equal(detail.data.sale_payload, undefined); assert.equal(detail.data.account_snapshot, undefined);
    assert.equal((await api(`/checkouts/${row.id}/confirm-received`, { amountKobo: row.dueKobo, actualMethod: 'Cash', account: 'drawer', reason: 'test', confirmed: true }, otherToken)).status, 403);
    assert.equal((await api('/sales/shared-location/refund', { reversalId: 'forbidden-refund' }, otherToken)).status, 410);
    const foreignHub = new Types.ObjectId();
    await db.model('Hub').create({ _id: foreignHub, hub_name: 'Other location', is_active: true });
    await db.model('User').updateOne({ _id: otherCashier }, { hub: foreignHub });
    await db.model('PosDevice').updateOne({ device_id: 'till-2' }, { hub: foreignHub });
    const foreignToken = jwt.sign({ sub: String(otherCashier), role: 'cashier', hubId: String(foreignHub), deviceId: 'till-2' });
    assert.equal((await api('/transactions/shared-location', undefined, foreignToken)).status, 404);
    assert.equal((await api('/transactions', undefined, foreignToken)).data.data.length, 0);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.equal((await db.model('Product').findById(product)).current_stock, 8);
  });
  it('paginates and filters checkout history without duplicating its legacy sale records', async () => {
    const rows = Array.from({ length: 53 }, (_, index) => ({ client_sale_id: 'page-' + index, hub, device_id: 'till-1', cashier,
      customer, customer_name: index % 2 ? 'Ada' : 'Bola', kind: 'sale', mode: 'full_payment', total_kobo: 100,
      due_kobo: 100, status: 'awaiting', createdAt: new Date('2026-11-05T10:00:00Z') }));
    await db.model('PosCheckout').insertMany(rows);
    const page = await api('/transactions'); assert.equal(page.data.data.length, 50); assert.ok(page.data.nextCursor);
    const second = await api('/transactions?before=' + page.data.nextCursor); assert.equal(second.data.data.length, 3);
    assert.equal(new Set([...page.data.data, ...second.data.data].map(row => row.reference)).size, 53);
    const filtered = await api('/transactions?q=Ada&date=2026-11-05&status=awaiting');
    assert.equal(filtered.data.data.length, 26);
    assert.equal((await api('/transactions?before=invalid')).status, 400);
    assert.equal((await api('/transactions?q=.*')).data.data.length, 0);
    await db.model('PosCheckout').updateOne({ client_sale_id: 'page-52' }, { status: 'review' });
    await db.model('PosCheckout').updateOne({ client_sale_id: 'page-51' }, { status: 'cancelled' });
    const pendingPage = await api('/transactions?status=pending');
    assert.equal(pendingPage.data.data.length, 50);
    assert.ok(pendingPage.data.nextCursor);
    const pendingRest = await api('/transactions?status=pending&before=' + pendingPage.data.nextCursor);
    const pendingRows = [...pendingPage.data.data, ...pendingRest.data.data];
    assert.equal(pendingRows.length, 52);
    assert.equal(pendingRows.filter(row => row.status === 'review').length, 1);
    const resolved = await api('/transactions?status=resolved');
    assert.deepEqual(resolved.data.data.map(row => row.status), ['cancelled']);
    const pending = await api('/transactions/page-0'); assert.equal(pending.data.receipt, null);
  });
  it('returns only receipts completed since the till last caught up, for its own cashier', async () => {
    const at = (minute) => new Date(Date.UTC(2026, 10, 5, 10, minute));
    const otherCashier = new Types.ObjectId();
    const base = { hub, device_id: 'till-1', customer, customer_name: 'Ada', kind: 'sale', mode: 'full_payment', total_kobo: 100, due_kobo: 100 };
    await db.model('PosCheckout').insertMany([
      { ...base, client_sale_id: 'since-old', cashier, status: 'completed', confirmed_at: at(0), receipt: { id: 'since-old' } },
      { ...base, client_sale_id: 'since-new', cashier, status: 'completed', confirmed_at: at(10), receipt: { id: 'since-new' } },
      { ...base, client_sale_id: 'since-newest', cashier, status: 'completed', confirmed_at: at(20), receipt: { id: 'since-newest' } },
      { ...base, client_sale_id: 'since-waiting', cashier, status: 'awaiting' },
      { ...base, client_sale_id: 'since-other-cashier', cashier: otherCashier, status: 'completed', confirmed_at: at(15), receipt: { id: 'x' } },
    ]);
    const page = await api('/checkouts?completedSince=' + at(10).toISOString());
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.deepEqual(page.data.data.map(row => row.clientSaleId), ['since-new', 'since-newest']);
    assert.equal(page.data.hasMore, false);
    assert.equal(page.data.data[1].confirmedAt, at(20).toISOString());
    assert.equal(page.data.data[0].attempts, undefined);
    assert.equal((await api('/checkouts?completedSince=not-a-date')).status, 400);
    const managerView = await api('/checkouts?completedSince=' + at(10).toISOString(), undefined, managerToken);
    assert.equal(managerView.data.data.length, 3);
  });
  it('records full and partial credit without treating debt as money received', async () => {
    const full = await create('full-credit', { paymentMode: 'full_credit', dueDate: '2099-01-01' }); assert.equal(full.status, 'completed');
    const partial = await create('partial-credit', { paymentMode: 'partial_credit', upfrontKobo: 8000, dueDate: '2099-01-01' });
    assert.equal((await manual(partial)).status, 201);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'partial-credit' }); assert.equal(sale.amount_paid, 80); assert.equal(sale.status, 'Pending');
    assert.equal((await db.model('CreditRecord').findById(sale.credit_record)).amount_owed, 120);
    assert.equal(full.receipt.receiptPayment.paidKobo, 0);
    assert.equal((await db.model('Sale').findOne({ client_sale_id: 'full-credit' })).payment_type, undefined);
  });
  it('reviews another actual collection method and records it, not cash', async () => {
    const row = await create('other-method');
    assert.equal((await manual(row, { actualMethod: 'Other', account: 'Store voucher register' })).status, 400);
    assert.equal((await review(row, { method: 'Other', reference: 'voucher-7' })).status, 201);
    assert.equal(await decide(row.id, 'approve'), 1);
    const result = await api('/checkouts/' + row.id);
    assert.equal(result.data.status, 'completed');
    assert.equal(result.data.receipt.payments[0].method, 'Other');
    assert.equal((await db.model('Sale').findOne()).payment_type, 'Other');
  });
  it('repays existing credit without creating a sale or touching inventory and rejects over-allocation', async () => {
    await create('credit', { paymentMode: 'full_credit', dueDate: '2099-01-01' });
    const credit = await db.model('CreditRecord').findOne();
    const input = { clientSaleId: 'repayment', customerId: String(customer), creditId: String(credit._id), amountKobo: 5000 };
    const collection = await api('/credit-collections', input); assert.equal(collection.status, 201);
    assert.equal((await manual(collection.data)).status, 201); assert.equal((await manual(collection.data)).status, 201);
    assert.equal(await db.model('Sale').countDocuments(), 1); assert.equal((await db.model('Product').findById(product)).current_stock, 8);
    const current = await db.model('CreditRecord').findById(credit._id); assert.equal(current.amount_owed, 150); assert.equal(current.payments.length, 1);
    assert.equal((await api('/credit-collections', { ...input, clientSaleId: 'too-much', amountKobo: 15001 })).status, 400);
  });
  it('matches signed Moniepoint card and transfer events by reference, and deduplicates them', async () => {
    const row = await attempt(await create('terminal'));
    assert.equal(pushCalls, 1);
    await attempt(row); assert.equal(pushCalls, 1);
    assert.equal((await webhook(row.attempts[0], {}, false)).status, 400);
    assert.equal((await webhook(row.attempts[0])).status, 201); await webhook(row.attempts[0]); await service.tick();
    assert.equal((await api(`/checkouts/${row.id}`)).data.status, 'completed'); assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
    assert.equal(await db.model('PosProviderTransaction').countDocuments(), 1);
    const card = await attempt(await create('terminal-card'), 'card-attempt', 'moniepoint', { method: 'any' });
    requests.get(card.attempts[0].reference).actualPaymentMethod = 'CARD_PURCHASE';
    await webhook(card.attempts[0]); await service.tick();
    const completed = (await api(`/checkouts/${card.id}`)).data;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.receipt.payments[0].method, 'Card');
  });
  it('handles webhook-before-response and recovers payment status after worker restart', async () => {
    nextBehavior = 'early-webhook'; const row = await attempt(await create('early'));
    assert.equal(row.status, 'completed');
    const second = await attempt(await create('recover'));
    requests.get(second.attempts[0].reference).paid = true;
    const { CheckoutService } = require('../dist/pos/checkout.service'), { PosService } = require('../dist/pos/pos.service');
    const restarted = new CheckoutService(db, app.get(PosService), app.get('PSP_AUDIT'));
    await restarted.poll(await db.model('PosPaymentAttempt').findById(second.attempts[0].id));
    assert.equal((await api(`/checkouts/${second.id}`)).data.status, 'completed');
  });
  it('deduplicates provider clicks and permits new pushes across orders', async () => {
    const first = await create('first');
    const results = await Promise.all([attempt(first), attempt(first)]);
    assert.equal(results[0].attempts.length, 1); assert.equal(pushCalls, 1);
    const second = await create('second');
    const next = await attempt(second, 'different', 'moniepoint', { method: 'card' });
    assert.equal(pushCalls, 2);
    assert.notEqual(next.attempts[0].reference, results[0].attempts[0].reference);
    assert.equal((await api(`/checkouts/${first.id}`)).data.attempts[0].status, 'pending');
    process.env.MONIEPOINT_ENABLED = 'false';
    await webhook(results[0].attempts[0]); await service.tick();
    assert.equal((await api(`/checkouts/${first.id}`)).data.status, 'completed');
  });
  it('refuses refunds and voids from a till and leaves the sale, credit and stock alone', async () => {
    const checkout = await create('refund-credit', { paymentMode: 'partial_credit', upfrontKobo: 8000, dueDate: '2099-01-01' });
    await manual(checkout);
    const before = await db.model('Sale').findOne({ client_sale_id: 'refund-credit' }).lean();
    const owedBefore = (await db.model('CreditRecord').findById(before.credit_record)).amount_owed;
    const stockBefore = (await db.model('Product').findById(product)).current_stock;
    const body = { reversalId: 'refund-one', total: -10000, lines: [{ productId: String(product), qty: 1, unitPrice: 10000, saleUnit: 'Units' }], payments: [{ method: 'Transfer', amount: -10000 }] };
    for (const path of ['/sales/refund-credit/refund', '/sales/refund-credit/void']) {
      const response = await api(path, body);
      assert.equal(response.status, 410, JSON.stringify(response.data));
      assert.equal(response.data.message, 'Refunds and voids are done in the CRM');
    }
    assert.equal(await db.model('Sale').countDocuments(), 1);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'refund-credit' });
    assert.equal(sale.status, before.status);
    assert.equal((await db.model('CreditRecord').findById(sale.credit_record)).amount_owed, owedBefore);
    assert.equal((await db.model('Product').findById(product)).current_stock, stockBefore);
    const history = await api('/transactions/refund-credit');
    assert.equal(history.data.actions.refund, false);
    assert.equal(history.data.actions.void, false);
  });
  it('publishes committed POS sales', async () => {
    const events = db.db.collection('engagement_sale_events');
    process.env.ENGAGEMENT_EVENTS_ENABLED = 'true';
    try {
      const row = await attempt(await create('engagement-sale'));
      await webhook(row.attempts[0]);
      await service.tick();
      const rows = await events.find().sort({ _id: 1 }).toArray();
      assert.equal(rows.length, 1);
      assert.equal(String(rows[0].after.customerId), String(customer));
    } finally {
      delete process.env.ENGAGEMENT_EVENTS_ENABLED;
      await events.deleteMany({});
    }
  });
  it('finishes an existing Bachs transfer without allowing a new Bachs request', async () => {
    const pos = app.get(require('../dist/pos/pos.service').PosService);
    let reservation;
    await pos.inventoryTransaction(async () => {
      reservation = await pos.reservePayment(actor, draft('existing-bachs'));
      await db.model('PosTransfer').create({ client_sale_id: 'existing-bachs', checkout_id: 'legacy-account', provider: 'bachs', hub,
        device_id: 'till-1', cashier, cashier_name: 'Cashier', status: 'awaiting', reservation_state: 'held',
        cart_total_kobo: reservation.snapshot.total, payable_kobo: reservation.snapshot.total, priced_snapshot: reservation.snapshot,
        allocations: reservation.allocations, sale_payload: { ...draft('existing-bachs'), customerName: 'Buyer' } });
    });
    assert.equal((await api('/payments/transfers', { clientSaleId: 'existing-bachs' })).data.status, 'awaiting');
    assert.equal((await api('/payments/transfers', { ...draft('new-bachs'), provider: 'bachs' })).status, 409);
    await db.model('Hub').updateOne({ _id: hub }, { pos_manual_payment_confirmation: true });
    assert.equal((await api('/payments/transfers/existing-bachs/confirm-received', {})).status, 201);
    // Older transfers may predate stored priced snapshots; the saved sale remains printable.
    await db.model('PosTransfer').updateOne({ client_sale_id: 'existing-bachs' }, { $unset: { priced_snapshot: '' } });
    const history = await api('/transactions');
    assert.equal(history.data.data.length, 1); assert.equal(history.data.data[0].receipt.receiptPayment.provider, 'bachs');
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.equal((await db.model('Product').findById(product)).current_stock, 8);
  });
  it('serializes CRM and POS repayments against the same ledger', async () => {
    require('../../fud-farmer-crm-be/node_modules/tsconfig-paths').register({ baseUrl: require('path').resolve(__dirname, '../../fud-farmer-crm-be/dist'), paths: { 'src/*': ['*'] } });
    const { CreditsService } = require('../../fud-farmer-crm-be/dist/credits/credits.service');
    const crm = new CreditsService(db.model('CreditRecord'), db.model('Customer'), db.model('Sale'), db,
      { fromRequest: () => ({ dataScope: 'all' }), canAccessCustomer: () => true });
    await create('credit-race', { paymentMode: 'full_credit', dueDate: '2099-01-01' });
    const credit = await db.model('CreditRecord').findOne();
    const repayment = await api('/credit-collections', { clientSaleId: 'pos-race', customerId: String(customer), creditId: String(credit._id), amountKobo: 15000 });
    const results = await Promise.allSettled([manual(repayment.data), crm.recordPayment(String(credit._id), { amount: 150, method: 'Cash' }, { _id: cashier, full_name: 'CRM cashier' })]);
    const latest = await db.model('CreditRecord').findById(credit._id);
    assert.equal(latest.amount_owed, 50); assert.equal(latest.payments.length, 1);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    assert.ok(results.some(result => result.status === 'fulfilled'));
  });
  it('permits a new push after a timeout and reviews late money after manual fallback', async () => {
    nextBehavior = 'timeout'; process.env.MONIEPOINT_HTTP_TIMEOUT_MS = '100';
    const row = await attempt(await create('timeout')); assert.equal(row.attempts[0].status, 'unknown');
    assert.equal((await api(`/checkouts/${row.id}/cancel`, {})).status, 409);
    assert.equal((await manual(row)).status, 201);
    assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
    await webhook(row.attempts[0]); await service.tick();
    assert.equal(await db.model('Sale').countDocuments(), 1);
    const reviews = await api('/checkouts/reviews', undefined, managerToken); assert.match(reviews.data.data[0].reason, /Additional payment/);
  });
  it('creates one full-credit sale after an expired Moniepoint transfer and collects against it', async () => {
    const checkout = await attempt(await create('expired-transfer'));
    const payment = checkout.attempts[0];
    requests.get(payment.reference).cancelled = true;
    await db.model('PosPaymentAttempt').collection.updateOne({ _id: new Types.ObjectId(payment.id) },
      { $set: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    const expired = await api('/checkouts/' + checkout.id + '?refresh=1');
    assert.equal(expired.data.attempts[0].status, 'failed');
    assert.ok(Date.parse(expired.data.transferGraceUntil) > Date.now());
    assert.equal(await db.model('Sale').countDocuments(), 0);
    await db.model('PosCheckout').updateOne({ _id: checkout.id }, { $set: { transfer_grace_until: new Date(0) } });
    await service.tick();
    await service.tick();

    const sale = await db.model('Sale').findOne({ client_sale_id: 'expired-transfer' });
    assert.equal(sale.payment_mode, 'Full Credit');
    assert.equal(sale.amount_paid, 0);
    assert.equal(sale.status, 'Pending');
    assert.equal(sale.items.length, 1);
    assert.equal(await db.model('Sale').countDocuments(), 1);
    const claim = () => api('/checkouts/transfer-reminders/claim', {}, managerToken);
    assert.equal((await claim()).data.data.id, checkout.id);
    assert.equal((await claim()).data.data, null);
    const path = '/checkouts/' + checkout.id + '/transfer-credit/resolve';
    const receipt = { action: 'confirm', confirmed: true, account: 'Bank', externalReference: 'bank-receipt-1' };
    assert.equal((await api(path, receipt, managerToken)).status, 201);
    assert.equal((await api(path, receipt, managerToken)).status, 201);
    // The transfer is checked in payment review before the credit is reduced.
    const repayment = await db.model('PosCheckout').findOne({ client_sale_id: 'transfer-repayment-' + checkout.id });
    assert.equal(repayment.status, 'payment_review');
    assert.equal(repayment.payment_review.submissions.length, 1);
    assert.equal(repayment.payment_review.submissions[0].reference, 'bank-receipt-1');
    const owed = await db.model('CreditRecord').findById(sale.credit_record);
    assert.equal(owed.amount_owed, owed.original_amount);
    assert.equal(await decide(repayment._id, 'approve'), 1);
    const credit = await db.model('CreditRecord').findById(sale.credit_record);
    assert.equal(credit.amount_owed, 0);
    assert.equal(credit.payments.length, 1);
    assert.equal(await db.model('Sale').countDocuments(), 1);
  });

  it('can snooze an automatically credited sale but leaves voiding it to the CRM', async () => {
    const row = await attempt(await create('expired-then-void'));
    await db.model('PosPaymentAttempt').updateOne({ _id: row.attempts[0].id }, { $set: { status: 'failed' } });
    await db.model('PosCheckout').updateOne({ _id: row.id }, { $set: { transfer_grace_until: new Date(0) } });
    await service.tick();
    assert.equal((await db.model('Product').findById(product)).current_stock, 8);
    const claim = () => api('/checkouts/transfer-reminders/claim', {}, managerToken);
    assert.equal((await claim()).data.data.id, row.id);
    assert.equal((await api('/checkouts/' + row.id + '/transfer-reminder/snooze', {}, managerToken)).status, 201);
    assert.equal((await claim()).data.data, null);
    await db.model('PosCheckout').updateOne({ _id: row.id }, { $set: { transfer_remind_at: new Date(0) } });
    assert.equal((await claim()).data.data.id, row.id);
    assert.equal((await claim()).data.data, null);
    const path = '/checkouts/' + row.id + '/transfer-credit/resolve';
    assert.equal((await api(path, { action: 'void' }, managerToken)).status, 400);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'expired-then-void' });
    assert.notEqual(sale.status, 'Voided');
    assert.notEqual((await db.model('CreditRecord').findById(sale.credit_record)).status, 'Voided');
    assert.equal((await db.model('Product').findById(product)).current_stock, 8);
  });

  it('keeps a transfer confirmed during the grace period as full payment', async () => {
    const row = await attempt(await create('paid-during-grace'));
    await db.model('PosPaymentAttempt').updateOne({ _id: row.attempts[0].id }, { $set: { status: 'failed' } });
    await db.model('PosCheckout').updateOne({ _id: row.id }, { $set: { transfer_grace_until: new Date(Date.now() + 60_000) } });
    assert.equal((await manual(row)).status, 201);
    await service.tick();
    const sale = await db.model('Sale').findOne({ client_sale_id: 'paid-during-grace' });
    assert.equal(sale.payment_mode, 'Full Payment');
    assert.equal(sale.status, 'Paid');
    assert.equal(await db.model('CreditRecord').countDocuments(), 0);
    assert.equal((await api('/checkouts/transfer-reminders/claim', {}, managerToken)).data.data, null);
  });

  it('corroborates manual confirmation of the same attempt and does not count it twice', async () => {
    const row = await attempt(await create('corroborated'));
    assert.equal((await review(row, { reference: row.attempts[0].reference })).status, 201);
    await webhook(row.attempts[0]); await service.tick();
    assert.equal((await api('/checkouts/' + row.id)).data.status, 'completed');
    assert.equal(await db.model('Sale').countDocuments(), 1); assert.equal(await db.model('PosWebhookInbox').countDocuments({ state: 'review' }), 0);
  });
  it('reviews wrong amounts and missing references rather than matching by amount or time', async () => {
    const row = await attempt(await create('mismatch'));
    await webhook(row.attempts[0], { amount: 1 }); await service.tick();
    assert.equal(await db.model('Sale').countDocuments(), 0);
    assert.ok(await db.model('PosWebhookInbox').exists({ state: 'review' }));
    await webhook(row.attempts[0], { merchantReference: null, transactionReference: 'unmatched-transaction' }); await service.tick();
    assert.equal(await db.model('Sale').countDocuments(), 0);
  });
  it('retains pending requests on server errors and does not accept a different terminal/business', async () => {
    nextBehavior = 'server-error'; const row = await attempt(await create('server-error'));
    assert.equal(row.attempts[0].status, 'unknown');
    assert.equal((await webhook(row.attempts[0], { businessId: 999 })).status, 400);
    await webhook(row.attempts[0], { terminalSerial: 'WRONG' }); await service.tick();
    assert.equal(await db.model('Sale').countDocuments(), 0);
  });
  it('offers manual collection with providers disabled and prevents old-client bypass', async () => {
    process.env.MONIEPOINT_ENABLED = 'false'; const options = await api('/checkouts/options');
    assert.equal(options.data.methods.find(m => m.id === 'manual').available, true);
    assert.equal(options.data.methods.find(m => m.id === 'moniepoint').available, false);
    assert.equal((await api('/sales', { ...draft('old'), hubId: String(hub), deviceId: 'till-1' })).status, 409);
    assert.equal((await api('/payments/transfers', draft('old-transfer'))).status, 409);
    assert.equal((await manual(await create('manual-disabled'))).status, 201);
  });
  it('no longer offers or accepts Squad, and leaves an old open Squad request to manual confirmation', async () => {
    const row = await create('squad-removed');
    const refused = await api(`/checkouts/${row.id}/payment-attempts`, { clientAttemptId: 'squad-attempt', provider: 'squad', method: 'transfer' });
    assert.equal(refused.status, 400);
    assert.equal((await fetch(base + '/pos/webhooks/squad', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404);
    const attempts = db.model('PosPaymentAttempt');
    const old = await attempts.create({ checkout: row.id, client_attempt_id: 'old-squad', merchant_reference: 'MP-old-squad', provider: 'squad',
      method: 'transfer', account_key: 'squad', status: 'unknown', amount_kobo: row.dueKobo });
    assert.equal(await service.poll(old, String(old._id)), 'checked');
    const after = await attempts.findById(old._id);
    assert.equal(after.status, 'failed'); assert.match(after.review_reason, /Squad is no longer supported/);
    assert.equal((await manual(row)).status, 201);
  });

  it('sends card and transfer payments for review with stock held, and approves them into one sale', async () => {
    process.env.POS_LIVE_ENABLED = 'true';
    const notices = db.db.collection('pos_live_notices'), crm = db.db.collection('crm_event_outbox');
    try {
      const row = await create('review-approve');
      assert.equal((await manual(row, { actualMethod: 'Transfer' })).status, 400);
      assert.equal((await manual(row, { actualMethod: 'Card' })).status, 400);
      assert.equal((await review(row, { reference: '' })).status, 400);
      // Split payments: a part may be smaller than the total. A transfer/card may be up to ₦1,000 over what's still to pay
      // (recorded as overpaid, specs/pos-overpayment.md), never more.
      assert.equal((await review(row, { amountKobo: String(row.dueKobo + 100_001) })).status, 400);
      assert.equal((await review(row, { method: 'Cash' })).status, 400);
      assert.equal((await review(row, { reference: '' }, { bytes: Buffer.from('not an image') })).status, 400);
      // No storage configured here: a photo is refused before anything changes.
      assert.equal((await review(row, { reference: '' }, { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) })).status, 503);
      const sent = await review(row, { method: 'Card', reference: 'POS-123', note: 'Customer used another terminal' });
      assert.equal(sent.status, 201, JSON.stringify(sent.data));
      assert.equal(sent.data.status, 'payment_review');
      assert.equal(sent.data.paymentReview.state, 'waiting');
      assert.equal(sent.data.canSubmitForReview, false);
      assert.equal(sent.data.receipt.status, 'payment_review');
      assert.equal(sent.data.receipt.payments[0].method, 'Card');
      assert.equal((await review(row, { method: 'Card', reference: 'POS-123' })).data.paymentReview.submissions.length, 1);
      assert.equal(await db.model('Sale').countDocuments(), 0);
      assert.deepEqual(await stock(), { current: 10, reserved: 2 });
      const [event] = await crm.find({ type: 'pos.payment_review.submitted.v1' }).toArray();
      assert.equal(await crm.countDocuments({ type: 'pos.payment_review.submitted.v1' }), 1);
      assert.equal(event.payload.client_sale_id, 'review-approve');
      assert.equal(event.payload.resubmission, false);
      assert.equal(event.payload.submitted_by, String(cashier));
      assert.equal((await api('/checkouts/' + row.id + '/cancel', {})).status, 409);
      assert.deepEqual((await api('/checkouts?paymentReview=open')).data.data.map(c => c.id), [row.id]);
      assert.equal(await decide(row.id, 'approve'), 1);
      assert.equal(await decide(row.id, 'approve'), 0);
      const done = (await api('/checkouts/' + row.id)).data;
      assert.equal(done.status, 'completed');
      assert.equal(done.receipt.status, 'completed');
      assert.equal(done.receipt.receiptPayment.confirmationSource, 'review');
      assert.equal(done.paymentReview.state, 'approved');
      assert.equal(done.paymentReview.submissions[0].decision, 'approved');
      assert.equal(await db.model('Sale').countDocuments(), 1);
      // The CRM records a card payment as POS.
      assert.equal((await db.model('Sale').findOne()).payment_type, 'POS');
      assert.deepEqual(await stock(), { current: 8, reserved: 0 });
      assert.equal(await notices.countDocuments({ kind: 'payment-confirmed', reference: 'review-approve' }), 1);
      assert.deepEqual((await api('/checkouts?paymentReview=open')).data.data, []);
    } finally {
      delete process.env.POS_LIVE_ENABLED;
      await notices.deleteMany({}); await crm.deleteMany({}); await db.db.collection('event_outbox').deleteMany({});
    }
  });

  it('rejects with a reason and keeps stock held until resubmitted, and lets a reviewer cancel the sale', async () => {
    process.env.POS_LIVE_ENABLED = 'true';
    const notices = db.db.collection('pos_live_notices'), crm = db.db.collection('crm_event_outbox');
    try {
      const row = await create('review-reject');
      assert.equal((await review(row)).status, 201);
      assert.equal(await decide(row.id, 'reject', 'No transfer found with this reference'), 1);
      const rejected = (await api('/checkouts/' + row.id)).data;
      assert.equal(rejected.status, 'payment_review');
      assert.equal(rejected.paymentReview.state, 'rejected');
      assert.equal(rejected.paymentReview.submissions[0].decisionReason, 'No transfer found with this reference');
      assert.equal(rejected.canSubmitForReview, true);
      assert.deepEqual(await stock(), { current: 10, reserved: 2 });
      const notice = await notices.findOne({ kind: 'payment-review-rejected' });
      assert.equal(notice.message, 'No transfer found with this reference');
      assert.deepEqual(notice.audience, { kind: 'till', hubId: String(hub), tillId: 'till-1' });
      assert.equal((await api('/checkouts?paymentReview=open')).data.data.length, 1);
      const again = await review(row, { clientSubmissionId: 'second', reference: 'bank-ref-2' });
      assert.equal(again.status, 201);
      assert.equal(again.data.paymentReview.state, 'waiting');
      assert.equal(again.data.paymentReview.submissions.length, 2);
      assert.equal((await crm.findOne({ 'payload.submission_id': again.data.paymentReview.submissions[1].id })).payload.resubmission, true);
      assert.equal(await decide(row.id, 'cancel', 'Customer never paid'), 1);
      const cancelled = (await api('/checkouts/' + row.id)).data;
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.paymentReview.state, 'cancelled');
      assert.equal(await db.model('Sale').countDocuments(), 0);
      assert.deepEqual(await stock(), { current: 10, reserved: 0 });
      assert.equal((await notices.findOne({ kind: 'payment-review-cancelled' })).message, 'Customer never paid');
      assert.equal((await review(row, { clientSubmissionId: 'third' })).status, 409);
    } finally {
      delete process.env.POS_LIVE_ENABLED;
      await notices.deleteMany({}); await crm.deleteMany({}); await db.db.collection('event_outbox').deleteMany({});
    }
  });

  it('returns a decision it cannot apply to the reviewers with the reason', async () => {
    const row = await create('review-broken');
    assert.equal((await review(row)).status, 201);
    await db.model('PosCheckout').updateOne({ _id: row.id }, { $set: { reservation_state: 'released' } });
    assert.equal(await decide(row.id, 'approve'), 1);
    const back = (await api('/checkouts/' + row.id)).data;
    assert.equal(back.status, 'payment_review');
    assert.equal(back.paymentReview.state, 'waiting');
    assert.match(back.paymentReview.error, /reservation/i);
    assert.equal(back.paymentReview.submissions[0].decision, null);
    assert.equal(await db.model('Sale').countDocuments(), 0);
  });

  it('persists one live till notice with a provider settlement and one scoped review notice', async () => {
    process.env.POS_LIVE_ENABLED = 'true';
    const notices = db.db.collection('pos_live_notices');
    const outbox = db.db.collection('event_outbox');
    try {
      const row = await attempt(await create('live-origin'));
      await webhook(row.attempts[0]);
      await webhook(row.attempts[0]);
      await service.tick();
      const [paid] = await notices.find().toArray();
      assert.equal(await notices.countDocuments(), 1);
      assert.deepEqual(paid.audience, { kind: 'till', hubId: String(hub), tillId: 'till-1' });
      assert.equal(paid.reference, row.clientSaleId);
      const next = await attempt(await create('live-review'));
      await webhook(next.attempts[0], { amount: 1 });
      await service.tick();
      const review = await notices.findOne({ kind: 'payment-review' });
      assert.deepEqual(review.audience, { kind: 'location-role', hubId: String(hub), role: 'pos-admin' });
      assert.equal(await outbox.countDocuments({ type: 'notification.ready.v1' }), 2);
    } finally {
      delete process.env.POS_LIVE_ENABLED;
      await notices.deleteMany({});
      await outbox.deleteMany({});
    }
  });

  it('suppresses an unsent queued request after manual completion and accepts another checkout', async () => {
    process.env.POS_PAYMENT_RECONCILIATION_MODE = 'bullmq';
    process.env.POS_PAYMENT_DISPATCH_MODE = 'bullmq';
    try {
      const row = await create('queued-no-redis');
      const [left, right] = await Promise.all([attempt(row), attempt(row)]);
      const queued = left.attempts[0];
      assert.equal(queued.status, 'queued');
      assert.equal(right.attempts[0].reference, queued.reference);
      assert.equal(pushCalls, 0);
      assert.equal(await db.model('PosPaymentAttempt').countDocuments(), 1);
      const other = await create('queued-terminal-contention');
      const otherQueued = (await attempt(other, 'other', 'moniepoint', { method: 'card' })).attempts[0];
      assert.equal(otherQueued.status, 'queued');
      assert.equal((await api(`/checkouts/${row.id}?refresh=1`)).data.attempts[0].status, 'queued');
      assert.equal((await manual(row, { attemptId: queued.id })).status, 400);
      assert.equal((await manual(row)).status, 201);
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      const stale = await db.model('PosPaymentAttempt').findById(queued.id).lean();
      assert.equal(stale.status, 'failed');
      assert.equal(await service.poll({ ...stale, status: 'queued' }, queued.id), 'stale');
      assert.equal(pushCalls, 0);
      assert.equal(await db.model('Sale').countDocuments(), 1);
      const disabled = otherQueued;
      process.env.MONIEPOINT_ENABLED = 'false';
      await service.poll(await db.model('PosPaymentAttempt').findById(disabled.id), disabled.id);
      assert.equal((await db.model('PosPaymentAttempt').findById(disabled.id)).status, 'failed');
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      assert.equal(pushCalls, 0);
    } finally {
      process.env.POS_PAYMENT_RECONCILIATION_MODE = 'legacy';
      delete process.env.POS_PAYMENT_DISPATCH_MODE;
    }
  });

  it('revalidates queued Moniepoint enrollment and mapping and safely cancels an unsent attempt', async () => {
    process.env.POS_PAYMENT_RECONCILIATION_MODE = 'bullmq';
    process.env.POS_PAYMENT_DISPATCH_MODE = 'bullmq';
    const terminals = process.env.MONIEPOINT_TERMINALS_JSON;
    const accounts = process.env.MONIEPOINT_ACCOUNTS_JSON;
    try {
      const row = await create('queued-revalidate');
      const attempts = db.model('PosPaymentAttempt');
      const devices = db.model('PosDevice');
      const locks = db.model('PosTerminalLock');
      const run = async (id, mutation, restore, expected) => {
        const queued = (await attempt(row, id)).attempts.at(-1);
        assert.equal(await locks.countDocuments(), 0);
        await mutation();
        await service.poll(await attempts.findById(queued.id), queued.id);
        await restore();
        const failed = await attempts.findById(queued.id);
        assert.equal(failed.status, 'failed');
        assert.match(failed.review_reason, expected);
        assert.equal(await locks.countDocuments(), 0);
        assert.equal(pushCalls, 0);
      };
      await run('till-revoked',
        () => devices.updateOne({ device_id: 'till-1' }, { $set: { revoked: true } }),
        () => devices.updateOne({ device_id: 'till-1' }, { $set: { revoked: false } }),
        /assignment changed/);
      await run('staff-inactive',
        () => db.model('User').updateOne({ _id: cashier }, { $set: { is_active: false } }),
        () => db.model('User').updateOne({ _id: cashier }, { $set: { is_active: true } }),
        /assignment changed/);
      await run('hub-inactive',
        () => db.model('Hub').updateOne({ _id: hub }, { $set: { is_active: false } }),
        () => db.model('Hub').updateOne({ _id: hub }, { $set: { is_active: true } }),
        /assignment changed/);
      await run('terminal-remapped',
        () => { const next = JSON.parse(terminals); next['till-1'].terminalSerial = 'SERIAL-2'; process.env.MONIEPOINT_TERMINALS_JSON = JSON.stringify(next); },
        () => { process.env.MONIEPOINT_TERMINALS_JSON = terminals; },
        /terminal assignment changed/);
      await run('business-remapped',
        () => { const next = JSON.parse(accounts); next.lagos.businessId = '200'; process.env.MONIEPOINT_ACCOUNTS_JSON = JSON.stringify(next); },
        () => { process.env.MONIEPOINT_ACCOUNTS_JSON = accounts; },
        /account or terminal assignment changed/);
      const queued = (await attempt(row, 'cancel-before-send')).attempts.at(-1);
      const snapshot = await attempts.findById(queued.id);
      const response = await api(`/checkouts/${row.id}/cancel`, {});
      assert.equal(response.status, 201);
      assert.equal(response.data.status, 'cancelled');
      assert.equal((await db.model('PosCheckout').findById(row.id)).reservation_state, 'released');
      assert.equal(await service.poll(snapshot, queued.id), 'stale');
      assert.equal(await locks.countDocuments(), 0);
      assert.equal(pushCalls, 0);
      assert.equal(await db.model('Sale').countDocuments(), 0);

      const racing = await create('queued-cancel-race');
      const racingAttempt = (await attempt(racing, 'race')).attempts[0];
      const racingSnapshot = await attempts.findById(racingAttempt.id);
      const [cancelResult] = await Promise.all([
        api(`/checkouts/${racing.id}/cancel`, {}),
        service.poll(racingSnapshot, racingAttempt.id),
      ]);
      if (cancelResult.status === 201) {
        assert.equal(pushCalls, 0);
        assert.equal(await locks.countDocuments(), 0);
      } else {
        assert.equal(cancelResult.status, 409);
        assert.equal(pushCalls, 1);
        assert.equal(await locks.countDocuments(), 0);
      }
    } finally {
      process.env.MONIEPOINT_TERMINALS_JSON = terminals;
      process.env.MONIEPOINT_ACCOUNTS_JSON = accounts;
      process.env.POS_PAYMENT_RECONCILIATION_MODE = 'legacy';
      delete process.env.POS_PAYMENT_DISPATCH_MODE;
    }
  });

  it('recovers verified webhooks, scheduled checks and outbound attempts through BullMQ', {
    skip: !process.env.EVENT_TEST_REDIS_BINARY && 'set EVENT_TEST_REDIS_BINARY for real BullMQ coverage',
    timeout: 60_000,
  }, async () => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const { createServer } = require('node:net');
    const { setTimeout: delay } = require('node:timers/promises');
    const { Queue, Worker } = require('bullmq');
    const Redis = require('ioredis');
    const { PaymentReconciliationRelay, paymentReconciliationQueue, reconcilePaymentJob } = require('../dist/events/payment-reconciliation');
    const portProbe = createServer();
    await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
    const address = { host: '127.0.0.1', port: portProbe.address().port };
    await new Promise(resolve => portProbe.close(resolve));
    const redis = new Redis({ ...address, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    redis.on('error', () => {});
    const inbox = db.model('PosWebhookInbox');
    const attempts = db.model('PosPaymentAttempt');
    const originalUpdate = inbox.updateOne;
    const logs = [], originalLog = console.log, originalError = console.error;
    const secret = 'sensitive-error-text-must-not-leave-the-worker';
    console.log = value => logs.push(String(value)); console.error = value => logs.push(String(value));
    let redisServer, jobs, worker;
    const waitFor = async predicate => {
      for (let count = 0; count < 120; count++) {
        if (await predicate()) return;
        await delay(100);
      }
      assert.fail('Payment reconciliation did not reach the expected state');
    };
    const startWorker = async () => {
      worker = new Worker(paymentReconciliationQueue, job => reconcilePaymentJob(db, service, job), { connection: address, concurrency: 4 });
      worker.on('error', () => {});
      await worker.waitUntilReady();
    };
    process.env.POS_PAYMENT_RECONCILIATION_MODE = 'bullmq';
    try {
      const checkout = await attempt(await create('queued-webhook'));
      const payment = checkout.attempts[0];
      assert.equal((await webhook(payment, {}, false)).status, 400);
      assert.equal(await inbox.countDocuments(), 0);
      assert.equal((await webhook(payment)).status, 201);
      assert.equal((await webhook(payment)).status, 201);
      assert.equal(await inbox.countDocuments(), 1);
      const event = await inbox.findOne();
      assert.ok(await db.collection('pos_psp_audit').findOne({ exchange_id: event.correlation_id, stage: 'webhook_received' }));
      await service.tick();
      assert.equal((await api(`/checkouts/${checkout.id}?refresh=1`)).data.status, 'awaiting');
      assert.equal(await db.model('Sale').countDocuments(), 0);
      assert.equal(await db.collection('pos_psp_audit').countDocuments({ operation: 'status_lookup' }), 0);

      redisServer = spawn(process.env.EVENT_TEST_REDIS_BINARY,
        ['--bind', address.host, '--port', String(address.port), '--save', '', '--appendonly', 'no'],
        { stdio: 'ignore', windowsHide: true });
      await redis.connect().catch(() => undefined);
      await waitFor(() => redis.status === 'ready');
      jobs = new Queue(paymentReconciliationQueue, { connection: redis });
      jobs.on('error', () => {});
      let relay = new PaymentReconciliationRelay(db, jobs);
      const jobId = `payment.webhook.received.v1-${event._id}-0`;
      await relay.dispatch();
      assert.deepEqual((await jobs.getJob(jobId)).data, { recordId: String(event._id) });
      await jobs.obliterate({ force: true }); // Redis lost jobs before any worker could consume them.
      assert.equal(await jobs.getJob(jobId), undefined);
      relay = new PaymentReconciliationRelay(db, jobs);
      await relay.dispatch();
      assert.ok(await jobs.getJob(jobId));

      // The financial commit succeeds, but the inbox acknowledgement and retry update both fail.
      inbox.updateOne = function (filter, ...args) {
        if (String(filter._id) === String(event._id) && filter.lease_owner) throw new Error(secret);
        return originalUpdate.call(this, filter, ...args);
      };
      await startWorker();
      await waitFor(async () => (await jobs.getJob(jobId))?.failedReason === 'reconciliation_error');
      assert.equal(await db.model('Sale').countDocuments(), 1);
      assert.equal((await inbox.findById(event._id)).state, 'pending');
      assert.ok(!JSON.stringify((await jobs.getJob(jobId)).stacktrace).includes(secret));
      await worker.close(); worker = undefined;
      inbox.updateOne = originalUpdate;
      await inbox.updateOne({ _id: event._id }, { $set: { lease_until: new Date(Date.now() - 1) } });
      await startWorker();
      await relay.dispatch();
      await waitFor(async () => (await inbox.findById(event._id)).state === 'done');
      assert.equal(await db.model('Sale').countDocuments(), 1);
      assert.equal(await db.model('PosProviderTransaction').countDocuments(), 1);
      assert.equal((await db.model('Product').findById(product)).current_stock, 8);

      const byStatus = await attempt(await create('queued-status-only'));
      const statusPayment = byStatus.attempts[0];
      requests.get(statusPayment.reference).paid = true;
      const due = new Date(Date.now() + 1000);
      await attempts.updateOne({ _id: statusPayment.id }, { $set: { next_check: due } });
      await relay.dispatch();
      const statusJobId = `payment.status.check.v1-${statusPayment.id}-${due.getTime()}`;
      const statusJob = await jobs.getJob(statusJobId);
      assert.equal(await statusJob.getState(), 'delayed');
      assert.deepEqual(statusJob.data, { recordId: statusPayment.id });
      await waitFor(async () => (await db.model('PosCheckout').findById(byStatus.id)).status === 'completed');
      assert.ok(await db.collection('pos_psp_audit').findOne({ correlation_id: statusPayment.id, operation: 'status_lookup', stage: 'http_response' }));
      assert.equal(await db.model('Sale').countDocuments(), 2);
      const trace = logs.map(line => JSON.parse(line)).filter(line => line.correlationId === event.correlation_id);
      assert.ok(trace.some(line => line.action === 'payment_webhook_persisted'));
      assert.ok(trace.some(line => line.action === 'payment_reconciliation_failed'));
      assert.ok(trace.some(line => line.action === 'payment_reconciliation_done'));
      assert.ok(!logs.join('\n').includes(secret));

      process.env.POS_PAYMENT_DISPATCH_MODE = 'bullmq';
      await worker.close(); worker = undefined;
      const pendingPush = await create('outbound-queued-moniepoint');
      const priorPushes = pushCalls;
      const queued = (await attempt(pendingPush)).attempts[0];
      assert.equal(queued.status, 'queued');
      assert.equal(pushCalls, priorPushes);
      const queuedRecord = await attempts.findById(queued.id);
      const dispatchJobId = `payment.status.check.v1-${queued.id}-${queuedRecord.next_check.getTime()}`;
      await relay.dispatch();
      assert.deepEqual((await jobs.getJob(dispatchJobId)).data, { recordId: queued.id });
      await jobs.obliterate({ force: true });
      assert.equal(await jobs.getJob(dispatchJobId), undefined);
      relay = new PaymentReconciliationRelay(db, jobs);
      await relay.dispatch();
      assert.ok(await jobs.getJob(dispatchJobId));
      process.env.POS_PAYMENT_DISPATCH_MODE = 'inline'; // Existing work remains recoverable after rollback.
      nextBehavior = 'server-error';
      await startWorker();
      await waitFor(async () => (await attempts.findById(queued.id)).status === 'unknown');
      assert.equal(pushCalls, priorPushes + 1);
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      await attempt(pendingPush);
      assert.equal(pushCalls, priorPushes + 1);
      requests.get(queued.reference).paid = true;
      await attempts.updateOne({ _id: queued.id }, { $set: { next_check: new Date() } });
      await relay.dispatch();
      await waitFor(async () => (await db.model('PosCheckout').findById(pendingPush.id)).status === 'completed');
      assert.ok(lookups.includes(queued.reference));
      assert.equal(pushCalls, priorPushes + 1);
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);

      assert.equal(await db.model('Sale').countDocuments(), 3);
    } finally {
      inbox.updateOne = originalUpdate;
      if (worker) await worker.close();
      redis.disconnect();
      if (jobs) await jobs.close();
      if (redisServer && redisServer.exitCode === null) {
        const exited = once(redisServer, 'exit'); redisServer.kill(); await exited;
      }
      process.env.POS_PAYMENT_RECONCILIATION_MODE = 'legacy';
      delete process.env.POS_PAYMENT_DISPATCH_MODE;
      console.log = originalLog; console.error = originalError;
    }
  });

  it('fences stale poll writes after a replacement poll takes ownership', async () => {
    const { MoniepointClient } = require('../dist/pos/moniepoint.client');
    const originalCheck = MoniepointClient.prototype.check;
    const row = await attempt(await create('stale-poll'));
    const payment = row.attempts[0];
    const model = db.model('PosPaymentAttempt');
    const evidence = { reference: payment.reference, terminalSerial: 'SERIAL-1', businessOwnerId: '101', currency: 'NGN', method: 'Transfer' };
    try {
      for (const lateResult of [
        () => ({ ...evidence, status: 'failed' }),
        () => { throw new Error('The original poll transport failed'); },
        () => ({ ...evidence, status: 'review', amountKobo: 1 }),
      ]) {
        let started, resume;
        const began = new Promise(resolve => { started = resolve; });
        const stalled = new Promise(resolve => { resume = resolve; });
        let calls = 0;
        MoniepointClient.prototype.check = async () => {
          if (++calls === 1) { started(); await stalled; return lateResult(); }
          return { ...evidence, status: 'pending' };
        };
        const oldPoll = service.poll(await model.findById(payment.id), payment.id);
        await began;
        try {
          await model.updateOne({ _id: payment.id }, { $set: { lease_until: new Date(Date.now() - 1) } });
          assert.equal(await service.poll(await model.findById(payment.id), payment.id), 'checked');
          const replacement = await model.findById(payment.id);
          resume();
          assert.equal(await oldPoll, 'stale');
          const actual = await model.findById(payment.id);
          assert.equal(actual.next_check.getTime(), replacement.next_check.getTime());
          assert.equal(actual.status, 'pending');
          assert.equal(actual.failures, 0);
          assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
          assert.equal(await db.model('PosWebhookInbox').countDocuments(), 0);
          assert.equal(await db.model('Sale').countDocuments(), 0);
        } finally {
          resume();
          await oldPoll;
        }
      }
      MoniepointClient.prototype.check = async () => {
        await model.updateOne({ _id: payment.id }, { $set: { lease_until: new Date(Date.now() - 1) } });
        return { ...evidence, status: 'paid', amountKobo: payment.payableKobo, transactionReference: 'valid-late-payment' };
      };
      await service.poll(await model.findById(payment.id), payment.id);
      assert.equal((await model.findById(payment.id)).status, 'paid');
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      assert.equal(await db.model('Sale').countDocuments(), 1);
    } finally {
      MoniepointClient.prototype.check = originalCheck;
    }
  });

  it('does not release a terminal when a stale provider dispatch returns a definite error', async () => {
    const { MoniepointClient } = require('../dist/pos/moniepoint.client');
    const { ProviderFailure } = require('../dist/pos/payment-provider');
    const originalOpen = MoniepointClient.prototype.open, originalCheck = MoniepointClient.prototype.check;
    let started, resume;
    const began = new Promise(resolve => { started = resolve; });
    const stalled = new Promise(resolve => { resume = resolve; });
    const model = db.model('PosPaymentAttempt');
    let opening;
    try {
      const row = await create('stale-dispatch');
      MoniepointClient.prototype.open = async () => {
        started(); await stalled; throw new ProviderFailure('Old request returned a definite error', true);
      };
      MoniepointClient.prototype.check = async reference => ({
        reference, terminalSerial: 'SERIAL-1', businessOwnerId: '101', status: 'pending',
      });
      opening = attempt(row);
      await began;
      const pending = await model.findOne({ checkout: row.id });
      await model.updateOne({ _id: pending._id }, { $set: { lease_until: new Date(Date.now() - 1) } });
      assert.equal(await service.poll(await model.findById(pending._id), String(pending._id)), 'checked');
      const scheduled = (await model.findById(pending._id)).next_check;
      resume();
      const result = await opening;
      assert.equal(result.attempts[0].status, 'pending');
      assert.equal((await model.findById(pending._id)).next_check.getTime(), scheduled.getTime());
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      assert.equal(await db.model('Sale').countDocuments(), 0);
    } finally {
      resume();
      await opening;
      MoniepointClient.prototype.open = originalOpen;
      MoniepointClient.prototype.check = originalCheck;
    }
  });

  it('audits requests, each webhook retry and rejection without duplicate sales; restricts reads to managers', async () => {
    const row = await attempt(await create('audit-evidence')), payment = row.attempts[0];
    const outbound = await db.collection('pos_psp_audit').find({ direction: 'outbound' }).toArray();
    assert.equal(outbound.length, 2);
    assert.equal(outbound[0].merchant_reference, payment.reference);
    assert.equal(outbound[0].provider_id, 'moniepoint'); assert.equal(outbound[0].account_key, 'lagos');
    assert.equal(outbound[0].amount_kobo, row.dueKobo); assert.equal(outbound[0].location_id, String(hub));
    assert.equal(outbound[0].exchange_id, outbound[1].exchange_id); assert.equal(outbound[1].http_status, 202);
    assert.equal((await webhook(payment, {}, false)).status, 400);
    assert.equal((await webhook(payment)).status, 201); assert.equal((await webhook(payment)).status, 201);
    await service.tick(); assert.equal(await db.model('Sale').countDocuments(), 1);
    const inbound = await db.collection('pos_psp_audit').find({ direction: 'inbound' }).toArray();
    assert.equal(inbound.filter(row => row.stage === 'webhook_received').length, 3);
    assert.equal(inbound.filter(row => row.stage === 'webhook_result' && row.verification_result === 'valid').length, 2);
    assert.ok(inbound.some(row => row.verification_result === 'invalid_signature_or_business' && !row.location_id));
    const serialized = JSON.stringify([...outbound, ...inbound]);
    assert.ok(!serialized.includes('test-webhook-secret')); assert.ok(!serialized.includes('test-key'));
    assert.equal((await api('/payment-audit')).status, 403);
    await app.get('PSP_AUDIT').append({ exchange_id: 'foreign', provider_id: 'squad', location_id: String(new Types.ObjectId()), stage: 'test' });
    const page = await api('/payment-audit', undefined, managerToken);
    assert.equal(page.status, 200); assert.ok(page.data.data.length > 0);
    assert.ok(page.data.data.every(item => item.location_id === String(hub)));
    assert.equal((await api('/payment-audit?provider=invalid', undefined, managerToken)).status, 400);
    const indexes = await db.collection('pos_psp_audit').indexes();
    assert.ok(indexes.every(index => index.expireAfterSeconds === undefined));
    await assert.rejects(db.model('PspAudit').updateOne({}, { $set: { stage: 'modified' } }), /append-only/);
  });

  it('keeps audit writes outside payment transaction rollback and records parser rejections', async () => {
    await assert.rejects(db.transaction(async () => {
      await app.get('PSP_AUDIT').append({ exchange_id: 'rollback-proof', provider_id: 'moniepoint', stage: 'test' });
      throw new Error('force rollback');
    }), /force rollback/);
    assert.ok(await db.collection('pos_psp_audit').findOne({ exchange_id: 'rollback-proof' }));
    const raw = '{"broken":';
    const response = await fetch(base + '/pos/webhooks/moniepoint/lagos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
    assert.equal(response.status, 400);
    const rejected = await db.collection('pos_psp_audit').findOne({ outcome: 'parser_rejected' });
    assert.ok(rejected); assert.equal(rejected.body_sha256, crypto.createHash('sha256').update(raw).digest('hex'));
    assert.equal(rejected.payload_format, 'non_json');
  });

  it('prevents unaudited provider requests and keeps an uncertain response locked', async () => {
    const audit = app.get('PSP_AUDIT'), append = audit.append.bind(audit);
    audit.append = async () => { throw new Error('storage unavailable'); };
    try {
      const row = await attempt(await create('audit-offline'));
      assert.equal(pushCalls, 0); assert.equal(row.attempts[0].status, 'failed');
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
    } finally { audit.append = append; }
    audit.append = async record => { if (record.stage === 'http_response') throw new Error('storage unavailable'); return append(record); };
    try {
      const row = await attempt(await create('audit-result-offline'));
      assert.equal(pushCalls, 1); assert.equal(row.attempts[0].status, 'unknown');
      assert.equal(await db.model('PosTerminalLock').countDocuments(), 0);
      assert.equal(await db.model('Sale').countDocuments(), 0);
    } finally { audit.append = append; }
  });

  it('does not acknowledge an unaudited webhook and safely accepts its later retry', async () => {
    const row = await attempt(await create('webhook-audit-offline')), payment = row.attempts[0];
    const audit = app.get('PSP_AUDIT'), append = audit.append.bind(audit);
    audit.append = async record => { if (record.stage === 'webhook_received') throw new Error('storage offline'); return append(record); };
    try { assert.equal((await webhook(payment)).status, 503); assert.equal(await db.model('PosWebhookInbox').countDocuments(), 0); }
    finally { audit.append = append; }
    audit.append = async record => { if (record.stage === 'webhook_result') throw new Error('storage offline'); return append(record); };
    try { assert.equal((await webhook(payment)).status, 503); assert.equal(await db.model('PosWebhookInbox').countDocuments(), 1); }
    finally { audit.append = append; }
    assert.equal((await webhook(payment)).status, 201); await service.tick();
    assert.equal(await db.model('Sale').countDocuments(), 1);
  });
  it('saves the unit the product has now, not an old one in the till\'s cart', async () => {
    const row = await create('old-unit', { lines: [{ productId: String(product), qty: 2, saleUnit: 'Liters', discount: 0 }] });
    const current = await create('current-unit');
    assert.equal(row.totalKobo, current.totalKobo);
    assert.equal((await manual(row)).status, 201);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'old-unit' }).lean();
    assert.deepEqual(sale.items.map(i => [i.unit, i.sale_unit]), sale.items.map(() => ['Units', 'Units']));
    assert.equal(sale.items.reduce((sum, i) => sum + i.quantity, 0), 2);
  });
  // A product stocked in Kg can have a carton price too: a carton takes its weighed kg, not 1 kg.
  it('sells a Kg product by the carton: the carton price, and the weighed kg off its stock', async () => {
    const laps = new Types.ObjectId();
    await db.model('Product').create({ _id: laps, name: 'Chicken Laps', sku: 'LAPS', unit_of_measure: 'Kg', current_stock: 50, base_selling_price: 4_800, carton_price: 46_000, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: laps, type: 'PURCHASE', quantity: 50, quantity_remaining: 50, unit_cost: 4_000, batch_number: 'L1', date: new Date('2026-01-01') }); });
    const line = (extra) => ({ lines: [{ productId: String(laps), discount: 0, ...extra }] });
    for (const [bad, reason] of [[{ qty: 1, saleUnit: 'Carton' }, /Weighed kg is required/], [{ qty: 0.7, saleUnit: 'Carton', saleWeightKg: 7 }, /multiple of 0.5/], [{ qty: 1, saleUnit: 'Carton', saleWeightKg: 51 }, /Insufficient/]]) {
      const refused = await api('/checkouts', draft('laps-bad-' + (bad.saleWeightKg || 0), line(bad)));
      assert.equal(refused.status, 400); assert.match(refused.data.message, reason);
    }
    const row = await create('laps-carton', line({ qty: 1.5, saleUnit: 'Carton', saleWeightKg: 15.4 }));
    assert.equal(row.totalKobo, 6_900_000);
    assert.equal((await db.model('Product').findById(laps).lean()).reserved_stock, 15.4);
    assert.equal((await manual(row)).status, 201);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'laps-carton' }).lean();
    assert.deepEqual(sale.items.map(i => [i.quantity, i.sale_unit, i.stock_quantity, i.sale_weight_kg, i.unit_price]), [[1.5, 'Carton', 15.4, 15.4, 46_000]]);
    assert.equal(sale.profit_amount, 7_400);
    const kg = await create('laps-kg', line({ qty: 2, saleUnit: 'Kg' }));
    assert.equal(kg.totalKobo, 960_000);
    assert.equal((await manual(kg)).status, 201);
    const left = await db.model('Product').findById(laps).lean();
    assert.deepEqual([left.current_stock, left.reserved_stock], [32.6, 0]);
  });
  // 1.1 kg x N3,800 is 418000.00000000006 kobo in float maths; the checkout was refused as not a whole kobo (live, 20 Dec 2026).
  it('prices a kg quantity to the whole kobo, so the checkout and its transfer review go through', async () => {
    const shawa = new Types.ObjectId();
    await db.model('Product').create({ _id: shawa, name: 'Shawa', sku: 'SHAWA', unit_of_measure: 'Kg', current_stock: 10, base_selling_price: 3800, hub });
    await db.transaction(async () => { await db.model('StockLog').create({ item: shawa, type: 'PURCHASE', quantity: 10, unit_price: 3800, unit_cost: 2700, batch_number: '007', date: new Date() }); });
    const lines = [{ productId: String(shawa), qty: 1.1, saleUnit: 'Kg', discount: 0 }];
    const quote = await api('/sales/quote', { hubId: String(hub), deviceId: 'till-1', lines, orderDiscount: 0 });
    assert.equal(quote.status, 201, JSON.stringify(quote.data)); assert.equal(quote.data.total, 418_000);
    const row = await create('shawa-1-1kg', { lines });
    assert.equal(row.totalKobo, 418_000); assert.equal(row.dueKobo, 418_000);
    const sent = await review(row, { amountKobo: '418000' });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(await decide(row.id, 'approve'), 1);
    const sale = await db.model('Sale').findOne({ client_sale_id: 'shawa-1-1kg' }).lean();
    assert.equal(sale.amount, 4180);
  });
});
