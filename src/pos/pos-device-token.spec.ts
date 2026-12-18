// @nestjs/jwt ships as ESM; a stand-in that round-trips payloads is enough here.
jest.mock('@nestjs/jwt', () => ({
  JwtService: class {
    sign(payload: object) {
      return Buffer.from(JSON.stringify(payload)).toString('base64url');
    }
    verify(token: string) {
      try {
        return JSON.parse(Buffer.from(token, 'base64url').toString());
      } catch {
        throw new Error('bad token');
      }
    }
  },
}));
jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));

import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { AllowDeviceToken, DEVICE_TOKEN_REFUSED, PosJwtGuard, type PosOutboxActor } from './pos-auth';
import { PosService } from './pos.service';

class Routes {
  @AllowDeviceToken()
  outbox() {}
  checkout() {}
}

describe('PosJwtGuard and device sync tokens', () => {
  const jwt = new JwtService();
  const guard = new PosJwtGuard(jwt, new Reflector());
  const ctx = (token: string | null, handler: keyof Routes) => {
    const req: any = { headers: token ? { authorization: `Bearer ${token}` } : {} };
    return {
      req,
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => Routes.prototype[handler],
      getClass: () => Routes,
    } as any;
  };
  const device = jwt.sign({ sub: 'device:till-1', role: 'device', hubId: 'h', deviceId: 'till-1' });
  const cashier = jwt.sign({ sub: 'u1', role: 'cashier', hubId: 'h', deviceId: 'till-1' });

  it('accepts a device token only on routes that allow it', () => {
    const allowed = ctx(device, 'outbox');
    expect(guard.canActivate(allowed)).toBe(true);
    expect(allowed.req.posUser).toMatchObject({ role: 'device', deviceId: 'till-1' });
    expect(() => guard.canActivate(ctx(device, 'checkout'))).toThrow(new ForbiddenException(DEVICE_TOKEN_REFUSED));
  });

  it('still accepts PIN sessions everywhere and refuses no token', () => {
    expect(guard.canActivate(ctx(cashier, 'checkout'))).toBe(true);
    expect(guard.canActivate(ctx(cashier, 'outbox'))).toBe(true);
    expect(() => guard.canActivate(ctx(null, 'outbox'))).toThrow(UnauthorizedException);
  });
});

describe('outbox records sent with a device sync token', () => {
  const hub = '000000000000000000000001';
  const cashier = '000000000000000000000002';
  const stranger = '000000000000000000000003';
  const manager = '000000000000000000000004';
  const deviceUser: PosOutboxActor = { sub: 'device:till-1', role: 'device', hubId: hub, deviceId: 'till-1' };

  function setup() {
    const service: any = Object.create(PosService.prototype);
    const writes: any[] = [];
    const people: Record<string, any> = {
      [cashier]: { _id: cashier, hub, is_active: false },
      [stranger]: { _id: stranger, hub: '000000000000000000000009' },
      [manager]: { _id: manager, hub: '000000000000000000000009' },
    };
    service.deviceModel = { findOne: jest.fn(async () => ({ hub, save: jest.fn() })) };
    service.userModel = { findById: jest.fn((id: string) => ({ lean: async () => people[String(id)] ?? null })) };
    service.hubModel = { findById: jest.fn(() => ({ lean: async () => ({ _id: hub, hub_manager: manager }) })) };
    const upsert = jest.fn(async (filter: any, update: any) => {
      writes.push({ filter, set: update.$set });
      return { ...update.$set, toObject: () => update.$set };
    });
    service.shiftModel = { findOneAndUpdate: upsert };
    service.assistModel = { findOneAndUpdate: upsert };
    service.countModel = { findOneAndUpdate: upsert };
    service.productModel = { find: () => ({ lean: async () => [] }) };
    return { service: service as PosService, writes };
  }

  it('records the named cashier, even one deactivated since', async () => {
    const { service, writes } = setup();
    await service.upsertShift(deviceUser, { id: 's1', deviceId: 'till-1', cashierId: cashier, status: 'closed' });
    expect(String(writes[0].set.cashier)).toBe(cashier);
    await service.upsertStockCount(deviceUser, { day: '2026-12-18', countedBy: 'Ada', countedById: cashier, counts: {} });
    expect(String(writes[1].set.counted_by_user)).toBe(cashier);
  });

  it('accepts the location’s manager', async () => {
    const { service, writes } = setup();
    await service.upsertAssist(deviceUser, { id: 'a1', cashierId: manager, type: 'other' });
    expect(String(writes[0].set.cashier)).toBe(manager);
  });

  it('refuses a cashier from another location, and a record naming no one', async () => {
    const { service, writes } = setup();
    await expect(service.upsertShift(deviceUser, { id: 's1', cashierId: stranger })).rejects.toThrow(
      'That staff member is not assigned to this location',
    );
    await expect(service.upsertShift(deviceUser, { id: 's1' })).rejects.toThrow(BadRequestException);
    await expect(service.upsertStockCount(deviceUser, { day: 'd', countedBy: 'Ada' })).rejects.toThrow(BadRequestException);
    expect(writes).toHaveLength(0);
  });

  it('refuses a device token for another till', async () => {
    const { service } = setup();
    await expect(service.upsertShift(deviceUser, { id: 's1', deviceId: 'till-2', cashierId: cashier })).rejects.toThrow(
      'Session is scoped to another till',
    );
  });
});
