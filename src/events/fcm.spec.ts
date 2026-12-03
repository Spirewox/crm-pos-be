import { createVerify, generateKeyPairSync } from 'node:crypto';
import {
  createFcmSender,
  fcmConfig,
  fcmRequest,
  isDeadTokenError,
  isValidFcmToken,
  type FcmMessage,
} from './fcm';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const account = {
  project_id: 'salesos-pos-test',
  client_email: 'pos-push@salesos-pos-test.iam.gserviceaccount.com',
  private_key: pem,
};

const message: FcmMessage = {
  title: 'Payment confirmed',
  body: 'Ref SALE-1',
  tag: 'payment-confirmed:SALE-1',
  data: { url: '/history/SALE-1', id: 'n1', kind: 'payment-confirmed' },
  ttlSeconds: 3600,
  highPriority: true,
};

describe('fcmConfig', () => {
  it('is off without a service account', () => {
    expect(fcmConfig({})).toBeNull();
  });

  it('reads the service-account JSON raw or base64', () => {
    const expected = {
      projectId: 'salesos-pos-test',
      clientEmail: account.client_email,
      privateKey: pem,
    };
    expect(fcmConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(account) })).toEqual(
      expected,
    );
    expect(
      fcmConfig({
        FCM_SERVICE_ACCOUNT: Buffer.from(JSON.stringify(account)).toString(
          'base64',
        ),
      }),
    ).toEqual(expected);
  });

  it('rejects malformed or incomplete accounts', () => {
    expect(fcmConfig({ FCM_SERVICE_ACCOUNT: '{not json' })).toBeNull();
    expect(
      fcmConfig({
        FCM_SERVICE_ACCOUNT: JSON.stringify({
          ...account,
          private_key: 'nope',
        }),
      }),
    ).toBeNull();
    expect(
      fcmConfig({
        FCM_SERVICE_ACCOUNT: JSON.stringify({
          ...account,
          project_id: '../../evil',
        }),
      }),
    ).toBeNull();
  });
});

describe('FCM tokens and messages', () => {
  it('validates token shape', () => {
    expect(isValidFcmToken('dQw4w9WgXcQ:APA91bH-abc_DEF0123456789')).toBe(true);
    for (const bad of [
      'short',
      'has spaces in it and is long enough',
      'x'.repeat(5000),
      42,
      undefined,
      'https://evil.example/x?y=1',
    ])
      expect(isValidFcmToken(bad)).toBe(false);
  });

  it('builds a v1 request with a replaceable Android notification', () => {
    expect(fcmRequest('token-123', message)).toEqual({
      message: {
        token: 'token-123',
        notification: { title: 'Payment confirmed', body: 'Ref SALE-1' },
        data: message.data,
        android: {
          priority: 'HIGH',
          ttl: '3600s',
          notification: {
            tag: 'payment-confirmed:SALE-1',
            channel_id: 'till-notices',
          },
        },
      },
    });
  });

  it('only treats unregistered tokens as dead', () => {
    expect(isDeadTokenError({ status: 404 })).toBe(true);
    expect(isDeadTokenError({ status: 400, fcmCode: 'UNREGISTERED' })).toBe(
      true,
    );
    expect(isDeadTokenError({ status: 400, fcmCode: 'INVALID_ARGUMENT' })).toBe(
      false,
    );
    expect(isDeadTokenError({ status: 503 })).toBe(false);
  });
});

describe('createFcmSender', () => {
  type Call = { url: string; body: string; headers: Record<string, string> };
  const json = (status: number, body: unknown) =>
    Promise.resolve({
      ok: status < 300,
      status,
      json: () => Promise.resolve(body),
    } as Response);
  /** Records what the sender sent: the token exchange posts a form, FCM posts JSON. */
  const record = (calls: Call[], url: string, init: RequestInit) =>
    calls.push({
      url,
      body:
        init.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init.body === 'string'
            ? init.body
            : '',
      headers: init.headers as Record<string, string>,
    });

  it('signs a service-account JWT, caches the access token, and sends', async () => {
    const calls: Call[] = [];
    let clock = 1_000_000_000_000;
    const fetchImpl: typeof fetch = (input, init) => {
      const url = input as string;
      record(calls, url, init ?? {});
      return url.includes('oauth2')
        ? json(200, { access_token: 'ya29.test', expires_in: 3600 })
        : json(200, { name: 'projects/x/messages/1' });
    };
    const send = createFcmSender(
      fcmConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(account) })!,
      fetchImpl,
      () => clock,
    );

    await send('token-a', message);
    clock += 30 * 60_000; // half an hour later: token still valid
    await send('token-b', message);

    const auth = calls.filter((c) => c.url.includes('oauth2'));
    const sends = calls.filter((c) => c.url.includes('messages:send'));
    expect(auth).toHaveLength(1);
    expect(
      sends.map(
        (c) =>
          (JSON.parse(c.body) as { message: { token: string } }).message.token,
      ),
    ).toEqual(['token-a', 'token-b']);
    expect(sends[0].url).toBe(
      'https://fcm.googleapis.com/v1/projects/salesos-pos-test/messages:send',
    );
    expect(sends[0].headers.Authorization).toBe('Bearer ya29.test');

    // The assertion is a valid RS256 JWT for this service account and the FCM scope.
    const assertion = new URLSearchParams(auth[0].body).get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    expect(
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
    expect(
      JSON.parse(Buffer.from(claims, 'base64url').toString()),
    ).toMatchObject({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    });

    clock += 40 * 60_000; // past expiry minus the safety minute: re-authenticates
    await send('token-c', message);
    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(2);
  });

  it('reports FCM error codes so dead tokens can be removed', async () => {
    const fetchImpl: typeof fetch = (input) =>
      (input as string).includes('oauth2')
        ? json(200, { access_token: 't', expires_in: 3600 })
        : json(404, {
            error: {
              status: 'NOT_FOUND',
              details: [{ errorCode: 'UNREGISTERED' }],
            },
          });
    const send = createFcmSender(
      fcmConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(account) })!,
      fetchImpl,
    );
    const error = await send('gone', message).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 404, fcmCode: 'UNREGISTERED' });
    expect(isDeadTokenError(error)).toBe(true);
  });

  it('fails clearly when Google refuses the service account', async () => {
    const fetchImpl: typeof fetch = () => json(400, { error: 'invalid_grant' });
    const send = createFcmSender(
      fcmConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(account) })!,
      fetchImpl,
    );
    await expect(send('t', message)).rejects.toMatchObject({
      message: 'fcm_auth_failed',
      status: 400,
    });
  });
});
