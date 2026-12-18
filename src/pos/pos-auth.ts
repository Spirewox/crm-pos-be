import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

/** A PIN session: a staff member signed in on a till. */
export type PosJwtPayload = {
  sub: string;
  role: 'cashier' | 'manager';
  hubId: string;
  ownershipType?: string | null;
  deviceId?: string;
};

/**
 * A device sync token (POST /pos/devices/sync/token): the till itself, with no one
 * signed in. Only routes marked `@AllowDeviceToken()` accept it.
 */
export type PosDeviceJwtPayload = {
  sub: string;
  role: 'device';
  hubId: string;
  ownershipType?: string | null;
  deviceId: string;
};

/** Who may send outbox records: a PIN session or the till's device sync token. */
export type PosOutboxActor = PosJwtPayload | PosDeviceJwtPayload;

export const DEVICE_TOKEN_REFUSED = 'A cashier must be signed in for this';
const ALLOW_DEVICE_TOKEN = 'pos:allow-device-token';

/** Lets a device sync token use this route: the outbox endpoints only (shifts, assists, stock counts, offline sales and customers, the customer cache). */
export const AllowDeviceToken = () => SetMetadata(ALLOW_DEVICE_TOKEN, true);

export const isDeviceToken = (user: PosOutboxActor): user is PosDeviceJwtPayload => user.role === 'device';

@Injectable()
export class PosJwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new UnauthorizedException('PIN session required');
    let payload: PosOutboxActor;
    try {
      payload = this.jwt.verify<PosOutboxActor>(token);
    } catch {
      throw new UnauthorizedException('PIN session expired');
    }
    if (
      isDeviceToken(payload) &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_DEVICE_TOKEN, [ctx.getHandler(), ctx.getClass()])
    ) {
      throw new ForbiddenException(DEVICE_TOKEN_REFUSED);
    }
    req.posUser = payload;
    return true;
  }
}

/** The route's caller: a PIN session, or on `@AllowDeviceToken()` routes possibly the till (type it PosOutboxActor there). */
export const PosUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): PosJwtPayload => {
    const req = ctx.switchToHttp().getRequest();
    if (!req.posUser) throw new UnauthorizedException('PIN session required');
    return req.posUser as PosJwtPayload;
  },
);
