/**
 * Device keys: how the Android POS app (crm-pos-mobile) binds a till without a
 * passkey.
 *
 * Android passkeys need a passkey manager, which in practice means a Google
 * account on the terminal. Instead the app makes its own P-256 key pair, keeps the
 * private key in the device's encrypted storage (Android Keystore) and registers
 * the public key with the same one-time registration code a passkey uses. Each
 * PIN sign-in then signs a fresh server challenge, so only that installed app can
 * unlock the till. Web tills keep using passkeys.
 *
 *   public key: base64url of the uncompressed P-256 point (65 bytes, 0x04 || x || y)
 *   signature:  base64url of ECDSA-SHA256, r || s (64 bytes, IEEE P1363)
 *   message:    UTF-8 of `salesos-pos/<purpose>\n<deviceId>\n<challenge>`
 *
 * The purpose and device id are part of what is signed, so a registration
 * signature can't be replayed as an unlock, nor one till's signature on another.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'crypto';

export const DEVICE_KEY_TYPE = 'device-key';
/**
 * `sync` signs for a device sync token, so the till can send its outbox with no
 * one signed in. Web tills sign it with a WebCrypto key of their own (registered
 * with POST /pos/devices/sync-key), since their passkey needs a person to tap.
 */
export type DeviceKeyPurpose = 'register' | 'unlock' | 'sync';

/** What the app sends with a sign-in in place of a WebAuthn assertion. */
export type DeviceKeyAssertion = {
  type: typeof DEVICE_KEY_TYPE;
  signature: string;
};

export function deviceKeyMessage(
  purpose: DeviceKeyPurpose,
  deviceId: string,
  challenge: string,
) {
  return Buffer.from(
    `salesos-pos/${purpose}\n${deviceId}\n${challenge}`,
    'utf8',
  );
}

const B64URL = /^[A-Za-z0-9_-]+$/;

/** The key object for a stored or submitted public key, or null when it isn't a valid P-256 point. */
export function deviceKeyObject(publicKey: unknown): KeyObject | null {
  if (typeof publicKey !== 'string' || !B64URL.test(publicKey)) return null;
  const raw = Buffer.from(publicKey, 'base64url');
  if (raw.length !== 65 || raw[0] !== 0x04) return null;
  try {
    return createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: raw.subarray(1, 33).toString('base64url'),
        y: raw.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
  } catch {
    return null; // not a point on the curve
  }
}

export function verifyDeviceKeySignature(
  publicKey: string,
  purpose: DeviceKeyPurpose,
  deviceId: string,
  challenge: string,
  signature: unknown,
): boolean {
  const key = deviceKeyObject(publicKey);
  if (!key || typeof signature !== 'string' || !B64URL.test(signature))
    return false;
  const sig = Buffer.from(signature, 'base64url');
  if (sig.length !== 64) return false;
  try {
    return verify(
      'sha256',
      deviceKeyMessage(purpose, deviceId, challenge),
      { key, dsaEncoding: 'ieee-p1363' },
      sig,
    );
  } catch {
    return false;
  }
}

/** Stable id for a device key, stored where a passkey keeps its credential id. */
export function deviceKeyCredentialId(publicKey: string) {
  return `dk_${createHash('sha256').update(publicKey).digest('base64url').slice(0, 32)}`;
}

export function isDeviceKeyAssertion(
  value: unknown,
): value is DeviceKeyAssertion {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === DEVICE_KEY_TYPE
  );
}
