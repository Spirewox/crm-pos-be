jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { DEVICE_SESSION_REFUSED, DEVICE_SESSION_WINDOW_MS, PosService } from './pos.service';
import type { PosDeviceJwtPayload, PosJwtPayload } from './pos-auth';

/** Offline mode phase 2: POST /pos/auth/device-session upgrades an offline sign-in. */
describe('device session (offline sign-in upgrade)', () => {
  const hubId = new Types.ObjectId();
  const otherHubId = new Types.ObjectId();
  const cashierId = new Types.ObjectId();
  const device: PosDeviceJwtPayload = { sub: 'device:till-A', role: 'device', hubId: hubId.toHexString(), deviceId: 'till-A' };
  let service: PosService;
  let state: any;
  let user: any;
  let hub: any;
  let deviceRow: any;

  beforeEach(() => {
    user = {
      _id: cashierId,
      full_name: 'Tolu Cashier',
      email: 'tolu@example.com',
      username: 'tolu.cashier',
      hub: hubId,
      is_active: true,
      auth_version: 2,
      role: { _id: new Types.ObjectId(), name: 'cashier' },
    };
    hub = { _id: hubId, hub_name: 'Lekki', is_active: true };
    deviceRow = { device_id: 'till-A', hub: hubId, staff_sign_ins: { [cashierId.toHexString()]: new Date() } };
    service = Object.create(PosService.prototype);
    state = service as any;
    state.jwt = { sign: jest.fn(() => 'pin-token') };
    state.deviceModel = { findOne: jest.fn(() => ({ lean: async () => deviceRow })) };
    state.hubModel = { findById: jest.fn(() => ({ lean: async () => hub })) };
    state.userModel = { findById: jest.fn(() => ({ populate: async () => user })) };
  });

  const ask = (body: Record<string, unknown> = {}) =>
    service.deviceSession(device, { staffId: cashierId.toHexString(), authVersion: 2, ...body });

  it('gives an active cashier at this location a PIN session with what the till saves', async () => {
    const result = await ask();
    expect(result.token).toBe('pin-token');
    expect(result.staff).toMatchObject({ id: cashierId.toHexString(), role: 'cashier', isActive: true });
    expect(result.authVersion).toBe(2);
    expect(result.permissions).toEqual([]);
    expect(result.canApproveDiscount).toBe(false);
    expect(result.location.offlineSignIn).toBe(true);
    expect(state.jwt.sign).toHaveBeenCalledWith(
      { sub: cashierId.toHexString(), role: 'cashier', hubId: hubId.toHexString(), ownershipType: null, deviceId: 'till-A' },
      { expiresIn: '12h' },
    );
  });

  it('also reads the sign-in record when Mongoose hands back a Map', async () => {
    deviceRow.staff_sign_ins = new Map([[cashierId.toHexString(), new Date()]]);
    await expect(ask()).resolves.toHaveProperty('token', 'pin-token');
  });

  it('refuses a PIN session token: only the till itself can ask', async () => {
    const pin: PosJwtPayload = { sub: new Types.ObjectId().toHexString(), role: 'manager', hubId: hubId.toHexString(), deviceId: 'till-A' };
    await expect(service.deviceSession(pin, { staffId: cashierId.toHexString(), authVersion: 2 })).rejects.toThrow(ForbiddenException);
  });

  it('refuses a deactivated person', async () => {
    user.is_active = false;
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.inactive);
  });

  it('refuses a person who no longer exists', async () => {
    user = null;
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.inactive);
  });

  it('refuses a person moved to another location', async () => {
    user.hub = otherHubId;
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.moved);
  });

  it('accepts the location’s manager even when their own hub is elsewhere', async () => {
    user.hub = otherHubId;
    user.role = { _id: new Types.ObjectId(), name: 'hub_manager' };
    hub.hub_manager = cashierId;
    const result = await ask();
    expect(result.staff?.role).toBe('manager');
    expect(result.canApproveDiscount).toBe(true);
  });

  it('refuses when the person’s access changed since their last online sign-in (auth_version)', async () => {
    user.auth_version = 3;
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.changed);
  });

  it('treats a missing auth_version as 0', async () => {
    delete user.auth_version;
    await expect(ask({ authVersion: 0 })).resolves.toHaveProperty('authVersion', 0);
  });

  it('refuses someone who never signed in online on this till, or not for over 4 days', async () => {
    deviceRow.staff_sign_ins = {};
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.notSeen);
    deviceRow.staff_sign_ins = { [cashierId.toHexString()]: new Date(Date.now() - DEVICE_SESSION_WINDOW_MS - 1000) };
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.notSeen);
  });

  it('refuses when the location turned offline sign-in off', async () => {
    hub.pos_offline_sign_in = false;
    await expect(ask()).rejects.toThrow(DEVICE_SESSION_REFUSED.disabled);
  });

  it('refuses a revoked till or one bound to another location', async () => {
    deviceRow = null;
    await expect(ask()).rejects.toThrow(ForbiddenException);
    deviceRow = { device_id: 'till-A', hub: otherHubId };
    await expect(ask()).rejects.toThrow('This till is bound to another location');
  });

  it('needs a valid staff id and auth version', async () => {
    await expect(ask({ staffId: 'nope' })).rejects.toThrow(BadRequestException);
    await expect(ask({ authVersion: undefined })).rejects.toThrow(BadRequestException);
    await expect(ask({ authVersion: -1 })).rejects.toThrow(BadRequestException);
  });
});
