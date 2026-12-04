export const TRANSFER_NEEDS_REVIEW = 'This payment needs checking before you retry. Do not start a new transfer for the same sale.';
export const TRANSFER_STAFF_EMAIL_REQUIRED = 'This till account needs an email before you can start a bank transfer.';

export class ProviderFailure extends Error {
  constructor(message: string, public readonly definite: boolean) { super(message); }
}
