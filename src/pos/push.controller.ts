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
import { isValidFcmToken } from '../events/fcm';
import { CheckoutService } from './checkout.service';
import { PosJwtGuard, type PosJwtPayload, PosUser } from './pos-auth';

export const POS_PUSH = 'POS_PUSH';

@Controller('pos/push')
export class PushController {
  constructor(
    @Inject(POS_PUSH) private readonly push: PosPush,
    private readonly checkouts: CheckoutService,
  ) {}

  /**
   * The POS VAPID public key, or `enabled: false` when browser push is not configured.
   * `fcm` says whether the Android app should register for push.
   */
  @Get('key')
  key() {
    return {
      enabled: this.push.webEnabled,
      publicKey: this.push.publicKey,
      fcm: this.push.androidEnabled,
    };
  }

  @Post('subscribe')
  @UseGuards(PosJwtGuard)
  @HttpCode(204)
  async subscribe(
    @PosUser() user: PosJwtPayload,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    if (!this.push.webEnabled)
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

  /** The Android app's FCM token for this till and the signed-in cashier. */
  @Post('fcm/register')
  @UseGuards(PosJwtGuard)
  @HttpCode(204)
  async registerAndroid(
    @PosUser() user: PosJwtPayload,
    @Body() body: { token?: unknown },
  ) {
    if (!this.push.androidEnabled)
      throw new ServiceUnavailableException(
        'Push notifications are not configured',
      );
    if (!user.deviceId)
      throw new BadRequestException(
        'Sign in on an enrolled till to enable notifications',
      );
    if (!isValidFcmToken(body?.token))
      throw new BadRequestException('Unsupported push token');
    await this.checkouts.actor(user);
    await this.push.registerDevice(user, body.token);
  }

  @Post('fcm/unregister')
  @UseGuards(PosJwtGuard)
  @HttpCode(204)
  async unregisterAndroid(
    @PosUser() user: PosJwtPayload,
    @Body() body: { token?: unknown },
  ) {
    if (!isValidFcmToken(body?.token))
      throw new BadRequestException('Unsupported push token');
    await this.push.unregisterDevice(user, body.token);
  }
}
