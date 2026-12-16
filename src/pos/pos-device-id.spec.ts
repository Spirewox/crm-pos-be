jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@simplewebauthn/server', () => ({ generateRegistrationOptions: jest.fn(async () => ({ challenge: 'challenge' })) }));
jest.mock('@simplewebauthn/server/helpers', () => ({}));
import { PosPasskeyService } from './pos-passkey.service';

describe('till ids issued by the backend', () => {
  function setup(known: Record<string, { hub: string; revoked?: boolean }> = {}) {
    const service: any = Object.create(PosPasskeyService.prototype);
    service.liveCode = jest.fn(async () => ({ hub: 'lagos', label: 'Front' }));
    service.saveChallenge = jest.fn(async () => undefined);
    service.rpID = () => 'pos.example.com';
    service.deviceModel = {
      findOne: jest.fn(({ device_id }) => ({ lean: async () => known[device_id] ?? null })),
      exists: jest.fn(async ({ device_id }) => (known[device_id] ? { _id: device_id } : null)),
    };
    return service;
  }

  it('issues a new plain id to a till that is not on record', async () => {
    const service = setup();
    const out = await service.registrationOptions('dev-local123', 'CODE', true);
    expect(out.deviceId).toMatch(/^[a-z2-9]{8}$/);
    expect(out.deviceId).not.toBe('dev-local123');
    expect(service.saveChallenge).toHaveBeenCalledWith(out.deviceId, 'registration', 'challenge', undefined);
  });

  it('keeps the id of a till already on record, so its history stays linked', async () => {
    const service = setup({ k7m2p9qr: { hub: 'lagos', revoked: true } });
    expect((await service.registrationOptions('k7m2p9qr', 'CODE', true)).deviceId).toBe('k7m2p9qr');
    expect(service.saveChallenge).toHaveBeenCalledWith('k7m2p9qr', 'registration', 'challenge', undefined);
  });

  it('gives a till on an old dev- id a new id and remembers which record it replaces', async () => {
    const service = setup({ 'dev-f73zpcjp': { hub: 'lagos', revoked: true } });
    const out = await service.registrationOptions('dev-f73zpcjp', 'CODE', true);
    expect(out.deviceId).toMatch(/^[a-z2-9]{8}$/);
    expect(service.saveChallenge).toHaveBeenCalledWith(out.deviceId, 'registration', 'challenge', 'dev-f73zpcjp');
  });

  it('never issues the rest of an old dev- id, which that till uses in its sale references', async () => {
    const service = setup();
    service.deviceModel.exists = jest.fn(async () => null);
    await service.registrationOptions('', 'CODE', true);
    const [filter] = service.deviceModel.exists.mock.calls[0];
    const [id, legacy] = filter.device_id.$in;
    expect(legacy).toBe(`dev-${id}`);
  });

  it('issues an id when the till sends none', async () => {
    expect((await setup().registrationOptions('', 'CODE', true)).deviceId).toMatch(/^[a-z2-9]{8}$/);
  });

  it('uses the till id as before for older app versions', async () => {
    const service = setup();
    expect((await service.registrationOptions('dev-old', 'CODE')).deviceId).toBe('dev-old');
    await expect(service.registrationOptions('', 'CODE')).rejects.toThrow('deviceId is required');
  });

  it('still refuses a till that is active at another location', async () => {
    const service = setup({ 'dev-busy': { hub: 'abuja' } });
    await expect(service.registrationOptions('dev-busy', 'CODE', true)).rejects.toThrow(/another location/);
  });
});
