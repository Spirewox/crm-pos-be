import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  isAllowedPushEndpoint,
  parseSubscription,
  PosPush,
} from '../events/pos-push';
import { CheckoutService } from './checkout.service';
import { PosJwtGuard, type PosJwtPayload, PosUser } from './pos-auth';

export const POS_PUSH = 'POS_PUSH';

@Controller('pos/push')
export class PushController {
  constructor(
    @Inject(POS_PUSH) private readonly push: PosPush,
    private readonly checkouts: CheckoutService,
  ) {}

  /** The POS VAPID public key, or `enabled: false` when push is not configured. */
  @Get('key')
  key() {
    return { enabled: this.push.enabled, publicKey: this.push.publicKey };
  }

  @Post('subscribe')
  @UseGuards(PosJwtGuard)
  @HttpCode(204)
  async subscribe(
    @PosUser() user: PosJwtPayload,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    if (!this.push.enabled)
      throw new ServiceUnavailableException(
        'Push notifications are not configured',
      );
    if (!user.deviceId)
      throw new BadRequestException(
        'Sign in on an enrolled till to enable notifications',
      );
    const subscription = parseSubscription(body);
    if (!subscription)
      throw new BadRequestException('Unsupported push subscription');
    await this.checkouts.actor(user);
    await this.push.subscribe(user, subscription, req.headers['user-agent']);
  }

  @Post('unsubscribe')
  @UseGuards(PosJwtGuard)
  @HttpCode(204)
  async unsubscribe(
    @PosUser() user: PosJwtPayload,
    @Body() body: { endpoint?: unknown },
  ) {
    if (!isAllowedPushEndpoint(body?.endpoint))
      throw new BadRequestException('Unsupported push subscription');
    await this.push.unsubscribe(user, body.endpoint);
  }
}
