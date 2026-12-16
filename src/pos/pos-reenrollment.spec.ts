jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@simplewebauthn/server', () => ({}));
jest.mock('@simplewebauthn/server/helpers', () => ({}));
import { PosPasskeyService } from './pos-passkey.service';

type Row = { device_id: string; hub: string; label?: string; revoked?: boolean; replaced_by?: string; public_key?: string };

describe('registering a till again', () => {
  /** An in-memory pos_devices plus the registration challenge the till was given. */
  function setup(rows: Row[], challenge: { replaces?: string } = {}, location = 'lagos') {
    const devices = rows.map(r => ({ ...r }));
    const find = (filter: any) => devices.filter(d => Object.entries(filter).every(([k, v]: [string, any]) =>
      v && typeof v === 'object' && '$ne' in v ? (d as any)[k] !== v.$ne : (d as any)[k] === v));
    const service: any = Object.create(PosPasskeyService.prototype);
    service.liveCode = jest.fn(async () => ({ hub: location }));
    service.claimCode = jest.fn(async () => ({ hub: location }));
    service.verifyDeviceKeyRegistration = jest.fn(() => ({ credential_id: 'new-key', public_key: 'new-public-key', key_type: 'device-key' }));
    service.challengeModel = {
      findOneAndDelete: jest.fn(async () => ({ challenge: 'challenge', expires_at: new Date(Date.now() + 60_000), ...challenge })),
      deleteMany: jest.fn(async () => undefined),
    };
    service.withTillLock = (_hub: string, work: (s: undefined) => Promise<unknown>) => work(undefined);
    service.deviceModel = {
      findOne: jest.fn(async (filter: any) => find(filter)[0] ?? null),
      find: jest.fn((filter: any) => ({ lean: async () => find(filter) })),
      findOneAndUpdate: jest.fn((filter: any, update: any, opts: any) => {
        const row = find(filter)[0];
        const before = row ? { ...row } : null;
        if (row) Object.assign(row, update.$set);
        const out = opts?.returnDocument === 'before' ? before : row;
        return Object.assign(Promise.resolve(out ?? null), { lean: async () => out ?? null });
      }),
      create: jest.fn(async ([doc]: Row[]) => { devices.push({ ...doc }); return [doc]; }),
    };
    const enroll = (deviceId: string) => service.enroll({ deviceId, code: 'CODE', deviceKey: { publicKey: 'k', signature: 's' } });
    return { service, devices, enroll };
  }

  it('moves a revoked till to a new location with its new key and clears old unlocks', async () => {
    const { devices, enroll, service } = setup([{ device_id: 'k7m2p9qr', hub: 'abuja', label: 'Till 1', revoked: true, public_key: 'old' }]);
    const out = await enroll('k7m2p9qr');
    expect(out).toMatchObject({ deviceId: 'k7m2p9qr', hubId: 'lagos', credentialId: 'new-key', label: 'Till 1' });
    expect(devices[0]).toMatchObject({ hub: 'lagos', public_key: 'new-public-key', revoked: false });
    expect(service.challengeModel.deleteMany).toHaveBeenCalledWith({ device_id: 'k7m2p9qr', kind: 'authentication' });
  });

  it('refuses a till that is still active at another location', async () => {
    const { enroll, service } = setup([{ device_id: 'k7m2p9qr', hub: 'abuja', label: 'Till 1' }]);
    await expect(enroll('k7m2p9qr')).rejects.toThrow(/another location/);
    expect(service.claimCode).not.toHaveBeenCalled();
  });

  it('retires the old dev- record of a till given a new id, and the till keeps its number', async () => {
    const { devices, enroll } = setup(
      [{ device_id: 'dev-f73zpcjp', hub: 'lagos', label: 'Till 1' }, { device_id: 'other111', hub: 'lagos', label: 'Till 2' }],
      { replaces: 'dev-f73zpcjp' },
    );
    const out = await enroll('n4xw8kte');
    expect(out).toMatchObject({ deviceId: 'n4xw8kte', label: 'Till 1' });
    expect(devices.find(d => d.device_id === 'dev-f73zpcjp')).toMatchObject({ revoked: true, replaced_by: 'n4xw8kte' });
    expect(devices.find(d => d.device_id === 'n4xw8kte')).toMatchObject({ hub: 'lagos', revoked: false, label: 'Till 1' });
  });

  it('leaves an old record at another location alone', async () => {
    const { devices, enroll } = setup([{ device_id: 'dev-f73zpcjp', hub: 'abuja', label: 'Till 1', revoked: true }], { replaces: 'dev-f73zpcjp' });
    expect((await enroll('n4xw8kte')).label).toBe('Till 1');
    expect(devices.find(d => d.device_id === 'dev-f73zpcjp')?.replaced_by).toBeUndefined();
  });
});
