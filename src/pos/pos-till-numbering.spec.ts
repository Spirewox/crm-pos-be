jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@simplewebauthn/server', () => ({}));
jest.mock('@simplewebauthn/server/helpers', () => ({}));
import { PosPasskeyService } from './pos-passkey.service';

describe('location till numbering', () => {
  /** `active` are the labels of the other, non-revoked tills at the location. */
  function setup(active: string[]) {
    const service: any = Object.create(PosPasskeyService.prototype);
    service.deviceModel = { find: jest.fn(() => ({ lean: async () => active.map(label => ({ label })) })) };
    return service;
  }
  it('starts at one for an empty location', async () => {
    expect(await setup([]).tillLabel('lagos', null)).toBe('Till 1');
  });
  it('takes the lowest free number, filling gaps', async () => {
    expect(await setup(['Till 1', 'Till 3', 'Front desk']).tillLabel('lagos', null)).toBe('Till 2');
    expect(await setup(['Till 1', 'Till 1', 'Till 2']).tillLabel('lagos', null)).toBe('Till 3');
  });
  it('only counts active tills, so a revoked till frees its number', async () => {
    const service = setup(['Till 2']);
    expect(await service.tillLabel('lagos', null)).toBe('Till 1');
    expect(service.deviceModel.find).toHaveBeenCalledWith({ hub: 'lagos', revoked: { $ne: true } }, null, { session: undefined });
  });
  it('keeps the same number when the till re-registers at its location', async () => {
    const service = setup(['Till 1']);
    expect(await service.tillLabel('lagos', { hub: 'lagos', label: 'Till 3', device_id: 'a' })).toBe('Till 3');
    expect(service.deviceModel.find).toHaveBeenCalledWith({ hub: 'lagos', revoked: { $ne: true }, device_id: { $ne: 'a' } }, null, { session: undefined });
  });
  it('gives a new number when its old one was taken while it was revoked', async () => {
    expect(await setup(['Till 1', 'Till 3']).tillLabel('lagos', { hub: 'lagos', label: 'Till 3', device_id: 'a' })).toBe('Till 2');
  });
  it('counts two-digit numbers', async () => {
    const labels = Array.from({ length: 10 }, (_, i) => `Till ${i + 1}`);
    expect(await setup(labels).tillLabel('lagos', null)).toBe('Till 11');
  });
  it('gives a new number when moving to another location', async () => {
    expect(await setup(['Till 1']).tillLabel('lagos', { hub: 'abuja', label: 'Till 1', device_id: 'a' })).toBe('Till 2');
  });
});
