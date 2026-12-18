jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@simplewebauthn/server', () => ({
  verifyAuthenticationResponse: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
  generateAuthenticationOptions: jest.fn(),
  generateRegistrationOptions: jest.fn(),
}));
jest.mock('@simplewebauthn/server/helpers', () => ({
  isoBase64URL: { toBuffer: (s: string) => Buffer.from(s, 'base64url') },
}));
import { generateKeyPairSync, sign, type KeyObject } from 'crypto';
import {
  deviceKeyCredentialId,
  deviceKeyMessage,
  deviceKeyObject,
  verifyDeviceKeySignature,
  type DeviceKeyPurpose,
} from './device-key';
import { PosPasskeyService } from './pos-passkey.service';

/** What crm-pos-mobile does: a P-256 key, the raw public point, r||s signatures. */
function appKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from(jwk.y!, 'base64url'),
  ]);
  return {
    publicKey: raw.toString('base64url'),
    sign: (
      purpose: DeviceKeyPurpose,
      deviceId: string,
      challenge: string,
      key: KeyObject = privateKey,
    ) =>
      sign('sha256', deviceKeyMessage(purpose, deviceId, challenge), {
        key,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
  };
}

describe('device keys', () => {
  it('accepts a signature over the exact purpose, till and challenge', () => {
    const key = appKey();
    const sig = key.sign('unlock', 'till-1', 'abc');
    expect(
      verifyDeviceKeySignature(key.publicKey, 'unlock', 'till-1', 'abc', sig),
    ).toBe(true);
    expect(
      verifyDeviceKeySignature(key.publicKey, 'register', 'till-1', 'abc', sig),
    ).toBe(false);
    expect(
      verifyDeviceKeySignature(key.publicKey, 'unlock', 'till-2', 'abc', sig),
    ).toBe(false);
    expect(
      verifyDeviceKeySignature(key.publicKey, 'unlock', 'till-1', 'abd', sig),
    ).toBe(false);
  });

  it('rejects another key, malformed keys and malformed signatures', () => {
    const key = appKey();
    const other = appKey();
    expect(
      verifyDeviceKeySignature(
        key.publicKey,
        'unlock',
        't',
        'c',
        other.sign('unlock', 't', 'c'),
      ),
    ).toBe(false);
    expect(deviceKeyObject('not a key')).toBeNull();
    expect(
      deviceKeyObject(Buffer.alloc(65, 4).toString('base64url')),
    ).toBeNull(); // not on the curve
    expect(deviceKeyObject(123)).toBeNull();
    expect(
      verifyDeviceKeySignature(key.publicKey, 'unlock', 't', 'c', 'AAAA'),
    ).toBe(false);
    expect(
      verifyDeviceKeySignature(key.publicKey, 'unlock', 't', 'c', undefined),
    ).toBe(false);
  });

  it('gives each key a stable id that is not a WebAuthn credential id', () => {
    const key = appKey();
    expect(deviceKeyCredentialId(key.publicKey)).toBe(
      deviceKeyCredentialId(key.publicKey),
    );
    expect(deviceKeyCredentialId(key.publicKey)).toMatch(/^dk_/);
  });
});

describe('PosPasskeyService with an Android app till', () => {
  const HUB = 'hub-1';

  function setup() {
    const devices = new Map<string, any>();
    const challenges = new Map<string, any>();
    const codes = [
      {
        code_hash: '',
        hub: HUB,
        expires_at: new Date(Date.now() + 60_000),
        used_at: null as Date | null,
      },
    ];
    const doc = (row: any) =>
      row && Object.assign(row, { save: jest.fn(() => Promise.resolve(row)) });
    const query = (row: any) =>
      Object.assign(Promise.resolve(doc(row)), {
        lean: () => Promise.resolve(row),
      });
    const service: any = Object.create(PosPasskeyService.prototype);
    service.deviceModel = {
      findOne: jest.fn((f: any) => {
        const row = devices.get(f.device_id);
        return query(row && !(f.revoked && row.revoked) ? row : null);
      }),
      find: jest.fn(() => ({
        lean: () => Promise.resolve([...devices.values()]),
      })),
      create: jest.fn((rows: any[]) => {
        for (const row of rows) devices.set(row.device_id, row);
        return Promise.resolve(rows);
      }),
      db: { transaction: (work: (session: unknown) => unknown) => work(undefined) },
      findOneAndUpdate: jest.fn((f: any, u: any) => {
        const row = Object.assign(devices.get(f.device_id), u.$set);
        return Promise.resolve(row);
      }),
    };
    service.sequenceModel = {
      findOneAndUpdate: jest.fn(() => Promise.resolve({ value: 1 })),
    };
    service.codeModel = {
      findOne: jest.fn((f: any) =>
        Promise.resolve(
          codes.find((c) => c.code_hash === f.code_hash && !c.used_at) ?? null,
        ),
      ),
      findOneAndUpdate: jest.fn((f: any) => {
        const row = codes.find(
          (c) => c.code_hash === f.code_hash && !c.used_at,
        );
        if (row) row.used_at = new Date();
        return Promise.resolve(row ?? null);
      }),
    };
    service.challengeModel = {
      findOneAndUpdate: jest.fn((f: any, u: any) => {
        challenges.set(`${f.device_id}:${f.kind}`, u.$set);
        return Promise.resolve(null);
      }),
      findOneAndDelete: jest.fn((f: any) => {
        const key = `${f.device_id}:${f.kind}`;
        const row = challenges.get(key);
        challenges.delete(key);
        return Promise.resolve(row ?? null);
      }),
      deleteMany: jest.fn(() => Promise.resolve()),
    };
    codes[0].code_hash = service.hashCode('CODE1234');
    return { service, devices, challenges };
  }

  async function register(
    service: any,
    challenges: Map<string, any>,
    key = appKey(),
    deviceId = 'till-1',
  ) {
    // The app asks for options only to get the challenge; it ignores the WebAuthn fields.
    challenges.set(`${deviceId}:registration`, {
      challenge: 'reg-challenge',
      expires_at: new Date(Date.now() + 60_000),
    });
    const out = await service.enroll({
      deviceId,
      code: 'CODE1234',
      deviceKey: {
        publicKey: key.publicKey,
        signature: key.sign('register', deviceId, 'reg-challenge'),
      },
    });
    return { key, out };
  }

  it('registers the till with its device key and spends the code', async () => {
    const { service, devices, challenges } = setup();
    const { key, out } = await register(service, challenges);
    expect(out).toMatchObject({
      deviceId: 'till-1',
      hubId: HUB,
      credentialId: deviceKeyCredentialId(key.publicKey),
      label: 'Till 1',
    });
    expect(devices.get('till-1')).toMatchObject({
      key_type: 'device-key',
      public_key: key.publicKey,
      revoked: false,
    });
    await expect(register(service, challenges)).rejects.toThrow(
      'That registration code is not valid',
    );
  });

  it('refuses a registration signed for another purpose or with a bad key', async () => {
    const { service, challenges } = setup();
    const key = appKey();
    challenges.set('till-1:registration', {
      challenge: 'reg-challenge',
      expires_at: new Date(Date.now() + 60_000),
    });
    await expect(
      service.enroll({
        deviceId: 'till-1',
        code: 'CODE1234',
        deviceKey: {
          publicKey: key.publicKey,
          signature: key.sign('unlock', 'till-1', 'reg-challenge'),
        },
      }),
    ).rejects.toThrow('This till could not be registered');
    challenges.set('till-1:registration', {
      challenge: 'reg-challenge',
      expires_at: new Date(Date.now() + 60_000),
    });
    await expect(
      service.enroll({
        deviceId: 'till-1',
        code: 'CODE1234',
        deviceKey: { publicKey: 'nope', signature: 'x' },
      }),
    ).rejects.toThrow('The device key is not valid');
  });

  it('reports the key type so the app knows how to unlock', async () => {
    const { service, challenges } = setup();
    await register(service, challenges);
    await expect(service.deviceStatus('till-1')).resolves.toEqual({
      registered: true,
      passkey: true,
      keyType: 'device-key',
    });
  });

  it('unlocks with a signature over a fresh challenge, once', async () => {
    const { service, challenges } = setup();
    const { key } = await register(service, challenges);
    const options = await service.authenticationOptions('till-1');
    expect(options).toMatchObject({ legacy: false, deviceKey: true });
    const assertion = {
      type: 'device-key',
      signature: key.sign('unlock', 'till-1', options.challenge),
    };
    await expect(
      service.verifyAssertion('till-1', assertion),
    ).resolves.toMatchObject({ device_id: 'till-1' });
    // The challenge is spent: the same signature can't unlock again.
    await expect(service.verifyAssertion('till-1', assertion)).rejects.toThrow(
      'The till unlock expired',
    );
  });

  it('refuses a signature from another key or a passkey assertion', async () => {
    const { service, challenges } = setup();
    await register(service, challenges);
    let options = await service.authenticationOptions('till-1');
    await expect(
      service.verifyAssertion('till-1', {
        type: 'device-key',
        signature: appKey().sign('unlock', 'till-1', options.challenge),
      }),
    ).rejects.toThrow('This till could not be unlocked');
    options = await service.authenticationOptions('till-1');
    await expect(
      service.verifyAssertion('till-1', {
        id: 'x',
        rawId: 'x',
        response: {},
        type: 'public-key',
      }),
    ).rejects.toThrow('This till could not be unlocked');
  });

  it('refuses a device-key signature on a passkey till', async () => {
    const { service, devices, challenges } = setup();
    devices.set('web-1', {
      device_id: 'web-1',
      hub: HUB,
      credential_id: 'cred',
      public_key: 'pk',
      key_type: 'passkey',
    });
    challenges.set('web-1:authentication', {
      challenge: 'c',
      expires_at: new Date(Date.now() + 60_000),
    });
    await expect(
      service.verifyAssertion('web-1', {
        type: 'device-key',
        signature: appKey().sign('unlock', 'web-1', 'c'),
      }),
    ).rejects.toThrow('This till could not be unlocked');
  });
});

describe('device sync tokens', () => {
  it('refuses a sync signature as an unlock, and an unlock signature as sync', () => {
    const key = appKey();
    const sync = key.sign('sync', 'till-1', 'c');
    const unlock = key.sign('unlock', 'till-1', 'c');
    expect(verifyDeviceKeySignature(key.publicKey, 'sync', 'till-1', 'c', sync)).toBe(true);
    expect(verifyDeviceKeySignature(key.publicKey, 'unlock', 'till-1', 'c', sync)).toBe(false);
    expect(verifyDeviceKeySignature(key.publicKey, 'sync', 'till-1', 'c', unlock)).toBe(false);
    expect(verifyDeviceKeySignature(key.publicKey, 'register', 'till-1', 'c', sync)).toBe(false);
  });

  function service(device: any) {
    const challenges = new Map<string, any>();
    const svc: any = Object.create(PosPasskeyService.prototype);
    const doc = () => device && Object.assign(device, { save: jest.fn(() => Promise.resolve(device)) });
    svc.deviceModel = {
      findOne: jest.fn(() => Object.assign(Promise.resolve(doc()), { lean: () => Promise.resolve(device) })),
      findOneAndUpdate: jest.fn((f: any, u: any) =>
        Promise.resolve(device && f.device_id === device.device_id && String(f.hub) === String(device.hub) ? Object.assign(device, u.$set) : null),
      ),
    };
    svc.challengeModel = {
      findOneAndUpdate: jest.fn((f: any, u: any) => {
        challenges.set(`${f.device_id}:${f.kind}`, u.$set);
        return Promise.resolve(null);
      }),
      findOneAndDelete: jest.fn((f: any) => {
        const k = `${f.device_id}:${f.kind}`;
        const row = challenges.get(k);
        challenges.delete(k);
        return Promise.resolve(row ?? null);
      }),
    };
    return svc;
  }

  it('lets an app till sign for sync with its device key, once per challenge', async () => {
    const key = appKey();
    const svc = service({ device_id: 'till-1', hub: 'h', key_type: 'device-key', public_key: key.publicKey, credential_id: 'dk_x' });
    const { challenge } = await svc.syncOptions('till-1');
    const signature = key.sign('sync', 'till-1', challenge);
    await expect(svc.verifySyncSignature('till-1', signature)).resolves.toMatchObject({ device_id: 'till-1' });
    await expect(svc.verifySyncSignature('till-1', signature)).rejects.toThrow('expired');
  });

  it('refuses an unlock signature for a sync token', async () => {
    const key = appKey();
    const svc = service({ device_id: 'till-1', hub: 'h', key_type: 'device-key', public_key: key.publicKey });
    const { challenge } = await svc.syncOptions('till-1');
    await expect(svc.verifySyncSignature('till-1', key.sign('unlock', 'till-1', challenge))).rejects.toThrow(
      'This till could not be verified for sync',
    );
  });

  it('uses a web till’s registered sync key, not its passkey', async () => {
    const syncKey = appKey();
    const hub = '64b000000000000000000001';
    const device = { device_id: 'web-1', hub, key_type: 'passkey', public_key: 'passkey-pk', credential_id: 'cred' };
    const svc = service(device);
    await expect(svc.syncOptions('web-1')).rejects.toThrow('This till has no sync key');
    await expect(svc.registerSyncKey('web-1', hub, 'not a key')).rejects.toThrow('The sync key is not valid');
    await expect(svc.registerSyncKey('web-1', hub, syncKey.publicKey)).resolves.toEqual({ ok: true });
    const { challenge } = await svc.syncOptions('web-1');
    await expect(svc.verifySyncSignature('web-1', syncKey.sign('sync', 'web-1', challenge))).resolves.toBeTruthy();
    // Registering again replaces the key: the old one no longer signs.
    const next = appKey();
    await svc.registerSyncKey('web-1', hub, next.publicKey);
    const again = await svc.syncOptions('web-1');
    await expect(svc.verifySyncSignature('web-1', syncKey.sign('sync', 'web-1', again.challenge))).rejects.toThrow(
      'could not be verified',
    );
  });
});
