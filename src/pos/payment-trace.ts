import { paymentLogError } from './payment-log';

/**
 * Structured payment logs (one JSON line each) so the payment flow can be followed in the
 * server logs: why a till's payment request was refused, what each provider call returned,
 * and what each webhook did. Never logs keys, signatures, raw bodies or customer details.
 */
export function paymentLog(level: 'info' | 'warn' | 'error', action: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({ level, scope: 'pos_payments', action, ...data });
  if (level === 'info') console.log(line);
  else console.error(line);
}

/** Routes whose failures are worth a payment log line. */
export function isPaymentPath(path: string): boolean {
  return /^\/pos\/(checkouts|payments|webhooks|credit-collections|sales)(\/|$)/.test(path);
}

/** A short, redacted version of provider or exception text for logs. */
export function safeMessage(value: unknown): string | undefined {
  if (value == null) return undefined;
  return paymentLogError(value) || paymentLogError({ message: value }) || undefined;
}

const on = (name: string) => process.env[name] === 'true';

/** Which payment switches are on. Values of secrets are never read out, only whether they are set. */
export function paymentReadiness() {
  const squadKey = process.env.SQUAD_SECRET_KEY || '';
  return {
    reservations_enabled: on('POS_PAYMENT_RESERVATIONS_ENABLED'),
    squad: {
      enabled: on('SQUAD_ENABLED'),
      dva_approved: on('SQUAD_DVA_APPROVED'),
      contract_verified: on('SQUAD_CONTRACT_VERIFIED'),
      secret_key_set: Boolean(squadKey),
      mode: !squadKey ? 'none' : squadKey.startsWith('sandbox_') ? 'sandbox' : 'live',
    },
    moniepoint_enabled: on('MONIEPOINT_ENABLED'),
  };
}
