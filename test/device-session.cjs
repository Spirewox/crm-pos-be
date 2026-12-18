// Build first (`pnpm build`), then: node --test test/device-session.cjs
// Real Nest routes and MongoDB. Offline mode phase 2 (specs/pos-offline-phase-2-offline-signin.md):
// a till upgrades someone's offline sign-in to a PIN session with POST /pos/auth/device-session.
require('reflect-metadata');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Types } = require('mongoose');

/** What the Z92 does: a P-256 key, the raw public point, r||s signatures (see src/pos/device-key.ts). */
function tillKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'),
    sign: (purpose, deviceId, challenge) => crypto.sign('sha256', Buffer.from(`salesos-pos/${purpose}\n${deviceId}\n${challenge}`),
      { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
}

describe('POST /pos/auth/device-session', () => {
  let replica, app, db, base, jwt;
  const hub = new Types.ObjectId(), otherHub = new Types.ObjectId(), cashier = new Types.ObjectId(), manager = new Types.ObjectId();
  let keyA, keyB;

  async function api(path, body, auth) {
    const response = await fetch(base + '/pos' + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }
  async function syncToken(deviceId, key) {
    const options = await api('/devices/sync/options', { deviceId });
    const issued = await api('/devices/sync/token', { deviceId, signature: key.sign('sync', deviceId, options.data.challenge) });
    assert.equal(issued.status, 201, JSON.stringify(issued.data));
    return issued.data.token;
  }
  /** An online PIN sign-in on a device-key till, as the Z92 does it. */
  async function signIn(deviceId, key, username, pin = '4826') {
    const options = await api('/devices/authenticate/options', { deviceId });
    const assertion = { type: 'device-key', signature: key.sign('unlock', deviceId, options.data.challenge) };
    return api('/auth/pin', { username, pin, deviceId, assertion });
  }

  before(async () => {
    process.env.POS_PAYMENT_WORKER_ENABLED = 'false';
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.NODE_ENV = 'dev'; process.env.MONGO_STRING_TEST = replica.getUri('device-session'); process.env.JWT_SECRET = 'local-test-only';
    const { NestFactory } = require('@nestjs/core'), { getConnectionToken } = require('@nestjs/mongoose'), { JwtService } = require('@nestjs/jwt');
    const { AppModule } = require('../dist/app.module');
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false }); await app.listen(0, '127.0.0.1');
    base = await app.getUrl(); db = app.get(getConnectionToken()); jwt = app.get(JwtService);
    await Promise.all(Object.values(db.models).map(model => model.init()));
  });
  after(async () => { await app?.close(); await replica?.stop(); });
  beforeEach(async () => {
    for (const model of Object.values(db.models)) await model.collection.deleteMany({});
    // The PIN rate limit counts every attempt per username for 10 minutes; start each test fresh.
    app.get(require('../dist/pos/pos.service').PosService).pinAttempts.clear();
    keyA = tillKey(); keyB = tillKey();
    const [cashierRole, managerRole] = await db.model('Role').create([{ name: 'cashier' }, { name: 'hub_manager' }]);
    await db.model('Hub').create([{ _id: hub, hub_name: 'Lagos', is_active: true, hub_manager: manager }, { _id: otherHub, hub_name: 'Abuja', is_active: true }]);
    const pin_hash = await bcrypt.hash('4826', 4);
    await db.model('User').create([
      { _id: cashier, full_name: 'Ada Cashier', email: 'ada@example.test', username: 'ada', hub, role: cashierRole._id, pin_hash, auth_version: 3 },
      { _id: manager, full_name: 'Bayo Manager', email: 'bayo@example.test', username: 'bayo', hub, role: managerRole._id, pin_hash },
    ]);
    await db.model('PosDevice').create([
      { device_id: 'till-a', hub, key_type: 'device-key', credential_id: 'dk_a', public_key: keyA.publicKey },
      { device_id: 'till-b', hub, key_type: 'device-key', credential_id: 'dk_b', public_key: keyB.publicKey },
    ]);
  });

  it('online PIN sign-in returns what the till saves for offline sign-in', async () => {
    const res = await signIn('till-a', keyA, 'ada');
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.authVersion, 3);
    assert.deepEqual(res.data.permissions, []);
    assert.equal(res.data.canApproveDiscount, false);
    assert.equal(res.data.location.offlineSignIn, true);
    const manager = await signIn('till-a', keyA, 'bayo');
    assert.equal(manager.data.canApproveDiscount, true);
    assert.equal(manager.data.authVersion, 0);
    const device = await db.model('PosDevice').findOne({ device_id: 'till-a' }).lean();
    assert.ok(device.staff_sign_ins[String(cashier)] instanceof Date);
  });

  it('online sign-in tells the till to forget a deactivated or moved person (codes), but only with the right PIN', async () => {
    await db.model('User').updateOne({ _id: cashier }, { $set: { is_active: false } });
    const wrong = await signIn('till-a', keyA, 'ada', '1111');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.code, undefined);
    const inactive = await signIn('till-a', keyA, 'ada');
    assert.equal(inactive.status, 403);
    assert.equal(inactive.data.code, 'staff_inactive');
    await db.model('User').updateOne({ _id: cashier }, { $set: { is_active: true, hub: otherHub } });
    const moved = await signIn('till-a', keyA, 'ada');
    assert.equal(moved.status, 403);
    assert.equal(moved.data.code, 'staff_moved');
  });

  it('an active cashier who signed in online on this till gets a PIN session that works', async () => {
    await signIn('till-a', keyA, 'ada');
    const res = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, await syncToken('till-a', keyA));
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.staff.id, String(cashier));
    const claims = jwt.verify(res.data.token);
    assert.equal(claims.sub, String(cashier));
    assert.equal(claims.role, 'cashier');
    assert.equal(claims.deviceId, 'till-a');
    // A normal PIN session: cashier-only endpoints accept it.
    const quote = await api('/sales/quote', { hubId: String(hub), deviceId: 'till-a', lines: [] }, res.data.token);
    assert.notEqual(quote.status, 401);
    assert.notEqual(quote.status, 403);
  });

  it('refuses an inactive person, and a bumped auth_version', async () => {
    await signIn('till-a', keyA, 'ada');
    const token = await syncToken('till-a', keyA);
    await db.model('User').updateOne({ _id: cashier }, { $set: { auth_version: 4 } });
    const changed = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, token);
    assert.equal(changed.status, 403);
    assert.equal(changed.data.message, 'Your access has changed. Sign in again with your PIN.');
    await db.model('User').updateOne({ _id: cashier }, { $set: { is_active: false, auth_version: 3 } });
    const inactive = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, token);
    assert.equal(inactive.status, 403);
    assert.equal(inactive.data.message, 'Your account has been deactivated. Ask a manager.');
  });

  it('refuses a person moved to another location', async () => {
    await signIn('till-a', keyA, 'ada');
    await db.model('User').updateOne({ _id: cashier }, { $set: { hub: otherHub } });
    const res = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, await syncToken('till-a', keyA));
    assert.equal(res.status, 403);
    assert.equal(res.data.message, 'You are no longer assigned to this location. Ask a manager.');
  });

  it('refuses the wrong device: one where the person never signed in online, or a revoked one', async () => {
    await signIn('till-a', keyA, 'ada');
    const other = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, await syncToken('till-b', keyB));
    assert.equal(other.status, 403);
    assert.equal(other.data.message, 'Sign in with your PIN while the till is online.');
    const token = await syncToken('till-a', keyA);
    await db.model('PosDevice').updateOne({ device_id: 'till-a' }, { $set: { revoked: true } });
    assert.equal((await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, token)).status, 403);
  });

  it('refuses a PIN session token, no token, and a location with offline sign-in turned off', async () => {
    const signedIn = await signIn('till-a', keyA, 'bayo');
    const asPin = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, signedIn.data.token);
    assert.equal(asPin.status, 403);
    assert.equal((await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 })).status, 401);
    await signIn('till-a', keyA, 'ada');
    await db.model('Hub').updateOne({ _id: hub }, { $set: { pos_offline_sign_in: false } });
    const off = await api('/auth/device-session', { staffId: String(cashier), authVersion: 3 }, await syncToken('till-a', keyA));
    assert.equal(off.status, 403);
    assert.equal(off.data.message, 'Offline sign-in is turned off for this location. Sign in with your PIN.');
    assert.equal((await signIn('till-a', keyA, 'ada')).data.location.offlineSignIn, false);
  });
});
