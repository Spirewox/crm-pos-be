import { Body, Controller, Get, GoneException, Header, Inject, Param, Patch, Post, Query, Redirect, Req, UseGuards } from '@nestjs/common';
import type { PspAuditService } from './psp-audit.service';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { AllowDeviceToken, PosJwtGuard, PosUser, type PosJwtPayload, type PosOutboxActor } from './pos-auth';
import { PosService } from './pos.service';
import { PosPasskeyService, type TillAssertion } from './pos-passkey.service';
import { PosTransferService } from './pos-transfer.service';
import { CheckoutService } from './checkout.service';
import { OfflineSalesService } from './offline-sales.service';
import {
  androidAppVersion,
  androidDownloadRedirect,
  publicApiOrigin,
} from './app-version';

export const REVERSALS_IN_CRM = 'Refunds and voids are done in the CRM';

@Controller('pos')
export class PosController {
  constructor(
    private readonly posService: PosService,
    private readonly passkeys: PosPasskeyService,
    private readonly transfers: PosTransferService,
    private readonly checkouts: CheckoutService,
    private readonly offlineSales: OfflineSalesService,
    @Inject('PSP_AUDIT') private readonly audit: PspAuditService,
  ) {}

  /** Minimum and latest Android POS builds; no auth, the app checks it before sign-in. */
  @Get('app/android')
  androidApp(@Req() req: Request) {
    return androidAppVersion(process.env, publicApiOrigin(req));
  }

  /** Stable APK address for tills and the web download page: a 302 to POS_ANDROID_UPDATE_URL, 404 when unset. */
  @Get('app/android/download')
  @Header('Cache-Control', 'no-store')
  @Redirect()
  androidDownload() {
    return androidDownloadRedirect();
  }

  @Get('locations')
  listLocations(@Query('deviceId') deviceId?: string) {
    return this.posService.listLocations(deviceId);
  }

  @Get('staff')
  listStaff(@Query('hubId') hubId?: string, @Query('storeId') storeId?: string, @Query('deviceId') deviceId?: string) {
    return this.posService.listStaff(hubId || storeId, deviceId);
  }

  @UseGuards(PosJwtGuard)
  @Post('staff')
  createStaff(
    @PosUser() user: PosJwtPayload,
    @Body() body: { full_name?: string; phone?: string; email?: string; pin?: string; username?: string },
  ) {
    return this.posService.createCashier(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Post('staff/:id/pin')
  resetStaffPin(@PosUser() user: PosJwtPayload, @Param('id') id: string) {
    return this.posService.resetCashierPin(user, id);
  }

  @Post('auth/pin')
  verifyPin(
    @Body()
    body: {
      hubId?: string;
      storeId?: string;
      userId?: string;
      username?: string;
      email?: string;
      pin: string;
      deviceId?: string;
      deviceLabel?: string;
      assertion?: TillAssertion;
    },
  ) {
    return this.posService.verifyPin(body);
  }

  /**
   * Offline mode phase 2: the till upgrades someone's offline sign-in to a PIN session when
   * the network returns. Device sync token only; body `{ staffId, authVersion }`.
   */
  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('auth/device-session')
  deviceSession(@PosUser() user: PosOutboxActor, @Body() body: { staffId?: unknown; authVersion?: unknown }) {
    return this.posService.deviceSession(user, body);
  }

  /** A supervisor's username/PIN check for approvals on this till session; signs no one in. */
  @UseGuards(PosJwtGuard)
  @Post('auth/supervisor')
  verifySupervisor(
    @PosUser() user: PosJwtPayload,
    @Body() body: { username?: string; email?: string; pin?: string },
  ) {
    return this.posService.verifySupervisor(user, body);
  }

  @Get('catalog')
  catalog(
    @Query('hubId') hubId?: string,
    @Query('storeId') storeId?: string,
    @Query('deviceId') deviceId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.posService.catalog(hubId || storeId || '', deviceId, limit, cursor);
  }

  @Get('devices/status')
  deviceStatus(@Query('deviceId') deviceId?: string) {
    return this.passkeys.deviceStatus(deviceId);
  }

  @Post('devices/register/options')
  registrationOptions(@Body() body: { deviceId?: string; code?: string; issueId?: boolean }) {
    return this.passkeys.registrationOptions(String(body.deviceId || ''), String(body.code || ''), body.issueId === true);
  }

  @Post('devices/enroll')
  enroll(
    @Body()
    body: {
      deviceId?: string;
      code?: string;
      label?: string;
      /** Web tills: the WebAuthn registration response. */
      response?: RegistrationResponseJSON;
      /** Android app tills: see device-key.ts. */
      deviceKey?: { publicKey?: unknown; signature?: unknown };
    },
  ) {
    return this.passkeys.enroll({
      deviceId: String(body.deviceId || ''),
      code: String(body.code || ''),
      label: body.label,
      response: body.response,
      deviceKey: body.deviceKey,
    });
  }

  @Post('devices/authenticate/options')
  authenticationOptions(@Body() body: { deviceId?: string }) {
    return this.passkeys.authenticationOptions(String(body.deviceId || ''));
  }

  /** A challenge for a device sync token (device-key.ts, purpose `sync`). */
  @Post('devices/sync/options')
  syncOptions(@Body() body: { deviceId?: string }) {
    return this.passkeys.syncOptions(String(body.deviceId || ''));
  }

  /** A device sync token: lets the till send its outbox with no one signed in. */
  @Post('devices/sync/token')
  syncToken(@Body() body: { deviceId?: string; signature?: unknown }) {
    return this.posService.syncToken(body);
  }

  /** Web tills: register (or replace) the WebCrypto key that signs device sync tokens. */
  @UseGuards(PosJwtGuard)
  @Post('devices/sync-key')
  registerSyncKey(@PosUser() user: PosJwtPayload, @Body() body: { publicKey?: unknown }) {
    return this.posService.registerSyncKey(user, body);
  }

  @Post('devices/bind')
  bindDevice(
    @Body() body: { deviceId?: string; hubId?: string; storeId?: string; label?: string },
  ) {
    return this.posService.bindDevice(body);
  }

  @UseGuards(PosJwtGuard)
  @Get('devices')
  listDevices(@PosUser() user: PosJwtPayload) {
    return this.posService.listDevices(user);
  }

  @UseGuards(PosJwtGuard)
  @Post('sales/quote')
  quoteSale(@PosUser() user: PosJwtPayload, @Body() body: Record<string, unknown>) {
    return this.posService.quoteSale(user, body);
  }

  // Offline mode phase 3: the outlet's customers, kept on the till for offline sales.
  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Get('customers/cache')
  customerCache(@PosUser() user: PosOutboxActor) {
    return this.offlineSales.customerList(user);
  }

  // Offline mode phase 3: a customer added on the till offline, sent ahead of its sale.
  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('offline-customers')
  offlineCustomer(@PosUser() user: PosOutboxActor, @Body() body: Record<string, unknown>) {
    return this.offlineSales.createCustomer(user, body);
  }

  // Offline mode phase 3: a cash sale made with the network down. Always accepted (offline-sales.service).
  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('offline-sales')
  offlineSale(@PosUser() user: PosOutboxActor, @Body() body: Record<string, unknown>) {
    return this.offlineSales.record(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('customers')
  searchCustomers(@PosUser() user: PosJwtPayload, @Query('q') q?: string) {
    return this.posService.searchCustomers(user, q);
  }

  @UseGuards(PosJwtGuard)
  @Post('customers')
  createCustomer(@PosUser() user: PosJwtPayload, @Body() body: { name?: string; phone?: string }) {
    return this.posService.createCustomer(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('payments/options')
  paymentOptions(@PosUser() user: PosJwtPayload) { return this.transfers.options(user); }

  @UseGuards(PosJwtGuard)
  @Post('payments/transfers/:clientSaleId/confirm-received')
  confirmReceived(@PosUser() user: PosJwtPayload, @Param('clientSaleId') id: string) { return this.transfers.confirmReceived(user, id); }

  @UseGuards(PosJwtGuard)
  @Post('payments/transfers')
  startTransfer(@PosUser() user: PosJwtPayload, @Body() body: Record<string, unknown>) {
    return this.transfers.start(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('payments/transfers')
  listTransfers(@PosUser() user: PosJwtPayload, @Query('deviceId') deviceId?: string, @Query('includePaid') includePaid?: string) {
    return this.transfers.list(user, deviceId, includePaid === 'true');
  }

  @UseGuards(PosJwtGuard)
  @Get('payments/transfers/:clientSaleId')
  transferStatus(
    @PosUser() user: PosJwtPayload,
    @Param('clientSaleId') clientSaleId: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.transfers.status(user, clientSaleId, refresh === '1');
  }

  @UseGuards(PosJwtGuard)
  @Post('payments/transfers/:clientSaleId/cancel')
  cancelTransfer(@PosUser() user: PosJwtPayload, @Param('clientSaleId') clientSaleId: string) {
    return this.transfers.cancel(user, clientSaleId);
  }

  @UseGuards(PosJwtGuard)
  @Post('sales')
  createSale(@PosUser() user: PosJwtPayload, @Body() body: Record<string, unknown>) {
    return this.posService.createSale(user, body);
  }

  // Refunds and voids are done in the CRM only. Older tills still send them, so
  // answer clearly instead of a bare 404.
  @UseGuards(PosJwtGuard)
  @Post('sales/:clientSaleId/refund')
  refundSale(): never {
    throw new GoneException(REVERSALS_IN_CRM);
  }

  @UseGuards(PosJwtGuard)
  @Post('sales/:clientSaleId/void')
  voidSale(): never {
    throw new GoneException(REVERSALS_IN_CRM);
  }

  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('shifts')
  upsertShift(@PosUser() user: PosOutboxActor, @Body() body: Record<string, unknown>) {
    return this.posService.upsertShift(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('shifts')
  listShifts(@PosUser() user: PosJwtPayload) {
    return this.posService.listShifts(user);
  }

  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('assists')
  upsertAssist(@PosUser() user: PosOutboxActor, @Body() body: Record<string, unknown>) {
    return this.posService.upsertAssist(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('assists')
  listAssists(@PosUser() user: PosJwtPayload) {
    return this.posService.listAssists(user);
  }

  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Patch('assists/:clientAssistId')
  patchAssist(
    @PosUser() user: PosOutboxActor,
    @Param('clientAssistId') clientAssistId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.posService.patchAssist(user, clientAssistId, body);
  }

  @UseGuards(PosJwtGuard)
  @AllowDeviceToken()
  @Post('stock-counts')
  upsertStockCount(@PosUser() user: PosOutboxActor, @Body() body: Record<string, unknown>) {
    return this.posService.upsertStockCount(user, body);
  }

  @UseGuards(PosJwtGuard)
  @Get('stock-counts')
  listStockCounts(@PosUser() user: PosJwtPayload) {
    return this.posService.listStockCounts(user);
  }
}
