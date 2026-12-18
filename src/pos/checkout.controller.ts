import { Body, Controller, Get, Inject, Param, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { PspAuditService } from './psp-audit.service';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CheckoutService } from './checkout.service';
import { AllowDeviceToken, PosJwtGuard, type PosJwtPayload, type PosOutboxActor, PosUser } from './pos-auth';
import { RECEIPT_PHOTO_MAX_BYTES, type UploadedPhoto } from './payment-review-photo';

@Controller('pos')
export class CheckoutController {
  constructor(private readonly checkouts: CheckoutService, @Inject('PSP_AUDIT') private readonly audit: PspAuditService) {}

  @Post('webhooks/moniepoint/:accountKey')
  moniepoint(@Param('accountKey') key: string, @Req() req: RawBodyRequest<Request>) {
    const raw = req.rawBody?.toString('utf8') || '';
    return this.audit.webhook('moniepoint', key, req.rawBody || raw, req.headers, trace => this.checkouts.receiveMoniepoint(key, raw, req.headers, trace));
  }

  @Get('checkouts/options') @UseGuards(PosJwtGuard)
  options(@PosUser() user: PosJwtPayload) { return this.checkouts.options(user); }

  @Get('checkouts/reviews') @UseGuards(PosJwtGuard)
  reviews(@PosUser() user: PosJwtPayload) { return this.checkouts.reviews(user); }

  @Get('checkouts') @UseGuards(PosJwtGuard)
  list(@PosUser() user: PosJwtPayload, @Query('before') before?: string, @Query('completedSince') completedSince?: string,
    @Query('paymentReview') paymentReview?: string, @Query('unfinished') unfinished?: string) {
    if (paymentReview === 'open') return this.checkouts.openReviews(user);
    if (unfinished === '1') return this.checkouts.unfinished(user);
    return completedSince ? this.checkouts.completedSince(user, completedSince) : this.checkouts.list(user, before);
  }

  @Post('checkouts/transfer-reminders/claim') @UseGuards(PosJwtGuard)
  claimTransferReminder(@PosUser() user: PosJwtPayload) { return this.checkouts.claimTransferReminder(user); }

  @Post('checkouts/:id/transfer-reminder/snooze') @UseGuards(PosJwtGuard)
  snoozeTransferReminder(@PosUser() user: PosJwtPayload, @Param('id') id: string) {
    return this.checkouts.snoozeTransferReminder(user, id);
  }

  @Post('checkouts/:id/transfer-credit/resolve') @UseGuards(PosJwtGuard)
  resolveTransferCredit(@PosUser() user: PosJwtPayload, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.checkouts.resolveTransferCredit(user, id, body);
  }

  @Post('checkouts') @UseGuards(PosJwtGuard)
  create(@PosUser() user: PosJwtPayload, @Body() body: Record<string, unknown>) { return this.checkouts.create(user, body); }

  @Get('checkouts/:id') @UseGuards(PosJwtGuard)
  get(@PosUser() user: PosJwtPayload, @Param('id') id: string, @Query('refresh') refresh?: string) { return this.checkouts.get(user, id, refresh === '1'); }

  @Post('checkouts/:id/payment-attempts') @UseGuards(PosJwtGuard)
  attempt(@PosUser() user: PosJwtPayload, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.checkouts.attempt(user, id, body); }

  @Post('checkouts/:id/confirm-received') @UseGuards(PosJwtGuard)
  manual(@PosUser() user: PosJwtPayload, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.checkouts.manual(user, id, body); }

  // Card, transfer and other payments: a reference, a receipt photo or both, checked by a reviewer in the CRM.
  // Offline mode phase 4: the till's device token may send the receipt photo of a payment it took offline.
  @Post('checkouts/:id/payment-review') @UseGuards(PosJwtGuard) @AllowDeviceToken()
  @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: RECEIPT_PHOTO_MAX_BYTES, files: 1 } }))
  submitForReview(@PosUser() user: PosOutboxActor, @Param('id') id: string, @Body() body: Record<string, unknown>, @UploadedFile() photo?: UploadedPhoto) {
    return this.checkouts.submitForReview(user, id, body, photo);
  }

  @Post('checkouts/:id/cancel') @UseGuards(PosJwtGuard)
  cancel(@PosUser() user: PosJwtPayload, @Param('id') id: string) { return this.checkouts.cancel(user, id); }

  /** A manager cancels an unfinished checkout (money taken, not complete) with a reason. */
  @Post('checkouts/:id/abandon') @UseGuards(PosJwtGuard)
  abandon(@PosUser() user: PosJwtPayload, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.checkouts.abandon(user, id, body); }

  @Get('customers/:id/credits') @UseGuards(PosJwtGuard)
  credits(@PosUser() user: PosJwtPayload, @Param('id') id: string) { return this.checkouts.credits(user, id); }

  @Post('credit-collections') @UseGuards(PosJwtGuard)
  repay(@PosUser() user: PosJwtPayload, @Body() body: Record<string, unknown>) { return this.checkouts.create(user, body, true); }
}
