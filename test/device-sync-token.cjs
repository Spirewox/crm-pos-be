// Build first (`pnpm build`), then: node --test test/device-sync-token.cjs
// Real Nest routes and MongoDB. A till with no one signed in gets a device sync token
// with its key and sends its outbox (offline mode phase 1, specs/pos-offline-phase-1-network-hardening.md).
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

/** What both tills do: a P-256 key, the raw public point, r||s signatures (see src/pos/device-key.ts). */
function tillKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'),
    sign: (purpose, deviceId, challenge) => crypto.sign('sha256', Buffer.from(`salesos-pos/${purpose}\n${deviceId}\n${challenge}`),
      { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
}

describe('device sync token', () => {
  let replica, app, db, base, jwt;
  const hub = new Types.ObjectId(), otherHub = new Types.ObjectId(), cashier = new Types.ObjectId(), foreigner = new Types.ObjectId(), product = new Types.ObjectId();
  let appKey, webKey;

  async function api(path, body, auth, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(base + '/pos' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  async function syncToken(deviceId, key, purpose = 'sync') {
    const options = await api('/devices/sync/options', { deviceId });
    assert.equal(options.status, 201, JSON.stringify(options.data));
    return api('/devices/sync/token', { deviceId, signature: key.sign(purpose, deviceId, options.data.challenge) });
  }

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false';
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('device-sync'); process.env.JWT_SECRET = 'local-test-only';
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); jwt = app.get(JwtService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
  });
  after(async () => { await app?.close(); await replica?.stop(); });
  beforeEach(async () => {
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    appKey = tillKey(); webKey = tillKey();
    const role = await db.model('Role').create({ name: 'cashier' });
    await db.model('Hub').create([{ _id: hub, hub_name: 'Lagos', is_active: true }, { _id: otherHub, hub_name: 'Abuja', is_active: true }]);
    await db.model('User').create([
      { _id: cashier, full_name: 'Ada', email: 'ada@example.test', hub, role: role._id },
      { _id: foreigner, full_name: 'Bayo', email: 'bayo@example.test', hub: otherHub, role: role._id },
    ]);
    await db.model('Product').create({ _id: product, name: 'Rice', sku: 'RICE', unit_of_measure: 'Units', current_stock: 10, base_selling_price: 100, hub });
    await db.model('PosDevice').create([
      { device_id: 'app-till', hub, key_type: 'device-key', credential_id: 'dk_app', public_key: appKey.publicKey },
      { device_id: 'web-till', hub, key_type: 'passkey', credential_id: 'cred-web', public_key: 'passkey-public-key' },
    ]);
  });

  it('gets a sync token with the app till’s device key and posts a shift and a stock count with it', async () => {
    const issued = await syncToken('app-till', appKey);
    assert.equal(issued.status, 201, JSON.stringify(issued.data));
    assert.ok(Date.parse(issued.data.expiresAt) > Date.now() + 23 * 3600_000);
    const token = issued.data.token;
    assert.deepEqual({ ...jwt.verify(token), iat: undefined, exp: undefined },
      { sub: 'device:app-till', role: 'device', hubId: String(hub), deviceId: 'app-till', ownershipType: null, iat: undefined, exp: undefined });

    const shift = await api('/shifts', { id: 'shift-1', deviceId: 'app-till', cashierId: String(cashier), cashierName: 'Ada', openedAt: new Date().toISOString(), openingFloat: 0, status: 'open' }, token);
    assert.equal(shift.status, 201, JSON.stringify(shift.data));
    const saved = await db.model('PosShift').findOne({ client_shift_id: 'shift-1' }).lean();
    assert.equal(String(saved.cashier), String(cashier));
    assert.equal(String(saved.hub), String(hub));

    const count = await api('/stock-counts', { day: '2026-12-18', deviceId: 'app-till', countedBy: 'Ada', countedById: String(cashier), counts: { [String(product)]: 9 } }, token);
    assert.equal(count.status, 201, JSON.stringify(count.data));
    assert.equal(count.data.data.variances[String(product)], -1);
    const counted = await db.model('PosStockCount').findOne({ day: '2026-12-18' }).lean();
    assert.equal(String(counted.counted_by_user), String(cashier));

    const assist = await api('/assists', { id: 'assist-1', deviceId: 'app-till', cashierId: String(cashier), cashierName: 'Ada', type: 'other', note: 'Help' }, token);
    assert.equal(assist.status, 201, JSON.stringify(assist.data));
  });

  it('is refused by checkout, sales and every other cashier endpoint', async () => {
    const { data: { token } } = await syncToken('app-till', appKey);
    for (const [path, body] of [
      ['/checkouts', { clientSaleId: 'x', lines: [] }],
      ['/sales', { clientSaleId: 'x' }],
      ['/sales/quote', { lines: [] }],
      ['/auth/supervisor', { username: 'ada', pin: '1234' }],
      ['/customers', { name: 'New' }],
      ['/payments/transfers', {}],
      ['/devices/sync-key', { publicKey: webKey.publicKey }],
    ]) {
      const res = await api(path, body, token);
      assert.equal(res.status, 403, `${path}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.message, 'A cashier must be signed in for this');
    }
    for (const path of ['/checkouts', '/shifts', '/payments/options']) {
      const res = await api(path, undefined, token);
      assert.equal(res.status, 403, `GET ${path}`);
    }
  });

  it('refuses a record naming a cashier from another outlet, or naming no one', async () => {
    const { data: { token } } = await syncToken('app-till', appKey);
    const foreign = await api('/shifts', { id: 'shift-2', deviceId: 'app-till', cashierId: String(foreigner), status: 'open' }, token);
    assert.equal(foreign.status, 403);
    assert.equal(foreign.data.message, 'That staff member is not assigned to this location');
    const anonymous = await api('/stock-counts', { day: '2026-12-18', countedBy: 'Someone', counts: {} }, token);
    assert.equal(anonymous.status, 400);
    const otherTill = await api('/shifts', { id: 'shift-3', deviceId: 'web-till', cashierId: String(cashier), status: 'open' }, token);
    assert.equal(otherTill.status, 403);
    assert.equal(await db.model('PosShift').countDocuments(), 0);
  });

  it('refuses an unlock signature, a reused challenge and a revoked till', async () => {
    const wrongPurpose = await syncToken('app-till', appKey, 'unlock');
    assert.equal(wrongPurpose.status, 403);
    const options = await api('/devices/sync/options', { deviceId: 'app-till' });
    const signature = appKey.sign('sync', 'app-till', options.data.challenge);
    assert.equal((await api('/devices/sync/token', { deviceId: 'app-till', signature })).status, 201);
    assert.equal((await api('/devices/sync/token', { deviceId: 'app-till', signature })).status, 403);
    await db.model('PosDevice').updateOne({ device_id: 'app-till' }, { $set: { revoked: true } });
    assert.equal((await api('/devices/sync/options', { deviceId: 'app-till' })).status, 403);
  });

  it('lets a signed-in web till register a WebCrypto sync key, then sync with it', async () => {
    assert.equal((await api('/devices/sync/options', { deviceId: 'web-till' })).status, 403); // no sync key yet
    const session = jwt.sign({ sub: String(cashier), role: 'cashier', hubId: String(hub), deviceId: 'web-till' });
    const registered = await api('/devices/sync-key', { publicKey: webKey.publicKey }, session);
    assert.equal(registered.status, 201, JSON.stringify(registered.data));
    const issued = await syncToken('web-till', webKey);
    assert.equal(issued.status, 201, JSON.stringify(issued.data));
    const shift = await api('/shifts', { id: 'web-shift', deviceId: 'web-till', cashierId: String(cashier), status: 'open' }, issued.data.token);
    assert.equal(shift.status, 201, JSON.stringify(shift.data));
    // Registering again replaces the key.
    const next = tillKey();
    await api('/devices/sync-key', { publicKey: next.publicKey }, session);
    assert.equal((await syncToken('web-till', webKey)).status, 403);
    assert.equal((await syncToken('web-till', next)).status, 201);
  });
});
