jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));
import { PosService } from './pos.service';

describe('cashier usernames chosen on the till', () => {
  function setup(existing: string[] = []) {
    const service: any = Object.create(PosService.prototype);
    const used = new Set(existing);
    service.userModel = {
      exists: jest.fn(async (filter: any) => (filter.$or.some((c: any) => used.has(c.username ?? c.email)) ? { _id: 'x' } : null)),
      findOne: jest.fn(async () => null),
      create: jest.fn(async (doc: any) => ({ _id: 'new-id', ...doc })),
    };
    service.roleModel = { findOne: jest.fn(async () => ({ _id: 'cashier-role' })) };
    const actor = { role: 'manager', hubId: '6a44d559d1cd6fdfac5b0f13' };
    const create = (dto: Record<string, string>) => service.createCashier(actor, { phone: '0800', ...dto });
    return { service, create };
  }

  it('uses the name as the username when it is free', async () => {
    const out = await setup().create({ full_name: 'Opeyemi' });
    expect(out.username).toBe('opeyemi');
    expect(out.staff.username).toBe('opeyemi');
  });

  it('joins names with a dot and numbers a taken one', async () => {
    expect((await setup().create({ full_name: 'Ade Bola' })).username).toBe('ade.bola');
    expect((await setup(['ade.bola', 'ade.bola2']).create({ full_name: 'Ade Bola' })).username).toBe('ade.bola3');
  });

  it('takes the username the manager asked for, in lower case', async () => {
    expect((await setup().create({ full_name: 'Opeyemi', username: 'Ope_1' })).username).toBe('ope_1');
  });

  it('refuses a requested username that is taken or malformed', async () => {
    await expect(setup(['ope']).create({ full_name: 'Opeyemi', username: 'ope' })).rejects.toThrow(/taken/);
    await expect(setup().create({ full_name: 'Opeyemi', username: 'ope yemi' })).rejects.toThrow(/letters, numbers/);
  });

  it('reports a username taken at the same moment as taken, not as a server error', async () => {
    const { service, create } = setup();
    service.userModel.create = jest.fn(async () => { throw Object.assign(new Error('dup'), { code: 11000 }); });
    await expect(create({ full_name: 'Opeyemi' })).rejects.toThrow(/taken/);
  });
});
