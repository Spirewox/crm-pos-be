jest.mock('@nestjs/mongoose', () => ({ InjectModel: () => () => undefined }));
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('./pos-passkey.service', () => ({ PosPasskeyService: class {} }));

import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import { PosService } from './pos.service';
import type { PosJwtPayload } from './pos-auth';

describe('supervisor PIN approval', () => {
  const hubId = new Types.ObjectId();
  const otherHubId = new Types.ObjectId();
  const session: PosJwtPayload = {
    sub: new Types.ObjectId().toHexString(),
    role: 'cashier',
    hubId: hubId.toHexString(),
    deviceId: 'till-A',
  };
  let service: PosService;
  let state: any;
  let users: Record<string, any>;

  beforeAll(async () => {
    const pinHash = await bcrypt.hash('4826', 4);
    users = {
      'ada.manager': {
        _id: new Types.ObjectId(),
        full_name: 'Ada Manager',
        email: 'ada@example.com',
        username: 'ada.manager',
        pin_hash: pinHash,
        hub: hubId,
        role: { _id: new Types.ObjectId(), name: 'hub_manager' },
      },
      'tolu.cashier': {
        _id: new Types.ObjectId(),
        full_name: 'Tolu Cashier',
        email: 'tolu@example.com',
        username: 'tolu.cashier',
        pin_hash: pinHash,
        hub: hubId,
        role: { _id: new Types.ObjectId(), name: 'cashier' },
      },
      'far.manager': {
        _id: new Types.ObjectId(),
        full_name: 'Far Manager',
        email: 'far@example.com',
        username: 'far.manager',
        pin_hash: pinHash,
        hub: otherHubId,
        role: { _id: new Types.ObjectId(), name: 'hub_manager' },
      },
      'no.pin': {
        _id: new Types.ObjectId(),
        full_name: 'No Pin',
        email: 'nopin@example.com',
        username: 'no.pin',
        hub: hubId,
        role: { _id: new Types.ObjectId(), name: 'hub_manager' },
      },
    };
  });

  beforeEach(() => {
    service = Object.create(PosService.prototype);
    state = service as any;
    state.pinAttempts = new Map();
    state.jwt = { sign: jest.fn() };
    state.deviceModel = {
      findOne: jest.fn(() => ({ lean: async () => ({ device_id: 'till-A', hub: hubId }) })),
    };
    state.hubModel = {
      findById: jest.fn(() => ({ lean: async () => ({ _id: hubId, hub_name: 'Lekki', is_active: true }) })),
    };
    state.userModel = {
      findById: jest.fn(),
      findOne: jest.fn((query: any) => {
        const name = query.$or[0].username;
        return { populate: async () => users[name] ?? null };
      }),
    };
  });

  it('returns the approver and that a manager can approve discounts', async () => {
    const result = await service.verifySupervisor(session, { username: 'Ada.Manager', pin: '4826' });
    expect(result).toEqual({
      approver: { id: users['ada.manager']._id.toHexString(), name: 'Ada Manager', role: 'manager' },
      hubId: session.hubId,
      permissions: ['discount.approve', 'refund.approve'],
      canApproveDiscount: true,
    });
  });

  it('verifies a cashier PIN but reports that the role cannot approve discounts', async () => {
    const result = await service.verifySupervisor(session, { username: 'tolu.cashier', pin: '4826' });
    expect(result.approver.role).toBe('cashier');
    expect(result.canApproveDiscount).toBe(false);
    expect(result.permissions).toEqual([]);
  });

  it('does not sign the supervisor in or issue a token', async () => {
    const result = await service.verifySupervisor(session, { username: 'ada.manager', pin: '4826' });
    expect(state.jwt.sign).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('token');
  });

  it('rejects a wrong PIN', async () => {
    await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '1111' }))
      .rejects.toThrow(UnauthorizedException);
  });

  it('rejects an unknown user and a user with no PIN set', async () => {
    await expect(service.verifySupervisor(session, { username: 'nobody', pin: '4826' }))
      .rejects.toThrow(UnauthorizedException);
    await expect(service.verifySupervisor(session, { username: 'no.pin', pin: '4826' }))
      .rejects.toThrow(UnauthorizedException);
  });

  it('rejects a malformed PIN or a missing username', async () => {
    await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '12' }))
      .rejects.toThrow(BadRequestException);
    await expect(service.verifySupervisor(session, { pin: '4826' }))
      .rejects.toThrow(BadRequestException);
  });

  it('says a deactivated supervisor is deactivated only when the PIN is right', async () => {
    users['ada.manager'].is_active = false;
    try {
      await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '1111' }))
        .rejects.toThrow(UnauthorizedException);
      const refused = await service.verifySupervisor(session, { username: 'ada.manager', pin: '4826' }).catch((e) => e);
      expect(refused).toBeInstanceOf(ForbiddenException);
      expect(refused.getResponse()).toMatchObject({ code: 'staff_inactive' });
    } finally {
      users['ada.manager'].is_active = true;
    }
  });

  it('rejects a manager from another location', async () => {
    await expect(service.verifySupervisor(session, { username: 'far.manager', pin: '4826' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('rejects a session whose till is revoked or bound elsewhere', async () => {
    state.deviceModel.findOne.mockReturnValueOnce({ lean: async () => null });
    await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '4826' }))
      .rejects.toThrow(ForbiddenException);
    state.deviceModel.findOne.mockReturnValueOnce({ lean: async () => ({ device_id: 'till-A', hub: otherHubId }) });
    await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '4826' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('shares the PIN attempt limit with till sign-in', async () => {
    for (let i = 0; i < 8; i++) {
      await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '0000' }))
        .rejects.toThrow('Invalid PIN');
    }
    await expect(service.verifySupervisor(session, { username: 'ada.manager', pin: '4826' }))
      .rejects.toThrow('Too many PIN attempts');
  });
});
