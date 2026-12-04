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
    expect(service.saveChallenge).toHaveBeenCalledWith(out.deviceId, 'registration', 'challenge');
  });

  it('keeps the id of a till already on record, so its history stays linked', async () => {
    const service = setup({ 'dev-f73zpcjp': { hub: 'lagos', revoked: true } });
    expect((await service.registrationOptions('dev-f73zpcjp', 'CODE', true)).deviceId).toBe('dev-f73zpcjp');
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
