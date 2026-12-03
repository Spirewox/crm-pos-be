import { createSign } from 'node:crypto';

/**
 * Firebase Cloud Messaging (HTTP v1) for the Android POS app.
 *
 * Browser tills keep using Web Push (pos-push.ts, VAPID). The Android app has
 * no service worker, so it registers an FCM device token instead. This sender
 * signs a Google service-account JWT with node:crypto and exchanges it for an
 * OAuth token, so no Firebase SDK is needed.
 *
 * Off unless FCM_SERVICE_ACCOUNT is set: the service-account JSON from the
 * Firebase console (Project settings → Service accounts), either raw or base64.
 */

export type FcmConfig = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

export function fcmConfig(
  env: NodeJS.ProcessEnv = process.env,
): FcmConfig | null {
  const raw = env.FCM_SERVICE_ACCOUNT?.trim();
  if (!raw) return null;
  let parsed: {
    project_id?: unknown;
    client_email?: unknown;
    private_key?: unknown;
  };
  try {
    parsed = JSON.parse(
      raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'),
    ) as typeof parsed;
  } catch {
    return null;
  }
  const { project_id, client_email, private_key } = parsed;
  if (typeof project_id !== 'string' || !/^[a-z0-9-]{4,64}$/.test(project_id))
    return null;
  if (typeof client_email !== 'string' || !client_email.includes('@'))
    return null;
  if (typeof private_key !== 'string' || !private_key.includes('PRIVATE KEY'))
    return null;
  return {
    projectId: project_id,
    clientEmail: client_email,
    privateKey: private_key,
  };
}

/** FCM registration tokens are long opaque strings of URL-safe characters. */
export function isValidFcmToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length >= 20 &&
    token.length <= 4096 &&
    /^[A-Za-z0-9:_-]+$/.test(token)
  );
}

export type FcmMessage = {
  title: string;
  body: string;
  tag: string;
  /** Delivered with the notification; the app opens `url` when it is tapped. */
  data: Record<string, string>;
  /** Seconds the message may wait while the till is offline. */
  ttlSeconds: number;
  highPriority: boolean;
};

/** The FCM v1 request body for one device. */
export function fcmRequest(token: string, message: FcmMessage) {
  return {
    message: {
      token,
      notification: { title: message.title, body: message.body || undefined },
      data: message.data,
      android: {
        priority: message.highPriority ? 'HIGH' : 'NORMAL',
        ttl: `${message.ttlSeconds}s`,
        // Same tag replaces the earlier notice instead of stacking a duplicate.
        notification: { tag: message.tag, channel_id: 'till-notices' },
      },
    },
  };
}

/**
 * An FCM error that means the token will never work again (uninstalled app,
 * rotated token). INVALID_ARGUMENT is deliberately not included: FCM also
 * returns it for a malformed message, and a bug in our payload must not delete
 * every till's valid token.
 */
export function isDeadTokenError(error: unknown): boolean {
  const e = error as { status?: number; fcmCode?: string } | null;
  return e?.status === 404 || e?.fcmCode === 'UNREGISTERED';
}

export type FcmSender = (token: string, message: FcmMessage) => Promise<void>;

type Fetch = typeof fetch;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const b64url = (value: string | Buffer) =>
  Buffer.from(value).toString('base64url');

/** Builds a sender for one Firebase project. The OAuth token is cached until a minute before it expires. */
export function createFcmSender(
  config: FcmConfig,
  fetchImpl: Fetch = fetch,
  now: () => number = Date.now,
): FcmSender {
  let cached: { token: string; expiresAt: number } | null = null;

  async function accessToken() {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.token;
    const issuedAt = Math.floor(now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: config.clientEmail,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: issuedAt,
        exp: issuedAt + 3600,
      }),
    );
    const signature = createSign('RSA-SHA256')
      .update(`${header}.${claims}`)
      .sign(config.privateKey);
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${b64url(signature)}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!response.ok || !body.access_token)
      throw Object.assign(new Error('fcm_auth_failed'), {
        status: response.status,
      });
    cached = {
      token: body.access_token,
      expiresAt: now() + (body.expires_in ?? 3600) * 1000,
    };
    return cached.token;
  }

  return async (token, message) => {
    const response = await fetchImpl(
      `https://fcm.googleapis.com/v1/projects/${config.projectId}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await accessToken()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(fcmRequest(token, message)),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (response.ok) return;
    const body = (await response.json().catch(() => ({}))) as {
      error?: { status?: string; details?: { errorCode?: string }[] };
    };
    const fcmCode =
      body.error?.details?.find((d) => d.errorCode)?.errorCode ??
      body.error?.status;
    throw Object.assign(new Error('fcm_send_failed'), {
      status: response.status,
      fcmCode,
    });
  };
}
