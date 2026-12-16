import { generateKeyPairSync } from 'node:crypto';
import { Types } from 'mongoose';
import webpush from 'web-push';
import {
  isAllowedPushEndpoint,
  parseSubscription,
  PosPush,
  pushConfig,
  pushPayload,
  fcmMessage,
  POS_PUSH_DEVICES,
} from './pos-push';
import type { FcmMessage } from './fcm';
import { processEvent } from './event-jobs';
import { liveNoticeEvent } from './live-notices';

describe('POS push endpoint allowlist', () => {
  it('accepts the browser push services and their subdomains', () => {
    for (const url of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/QGx',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ])
      expect(isAllowedPushEndpoint(url)).toBe(true);
  });

  it('rejects other hosts, look-alikes, http, custom ports and credentials', () => {
    for (const url of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com.evil.com/x',
      'https://evilfcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://localhost/x',
      'https://127.0.0.1/x',
      'https://169.254.169.254/latest',
      'https://crm-pos-be.internal/x',
      'not a url',
      `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
      42,
      undefined,
    ])
      expect(isAllowedPushEndpoint(url)).toBe(false);
  });

  it('only parses well-formed subscriptions to an allowed host', () => {
    const keys = {
      p256dh:
        'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    };
    expect(
      parseSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/x',
        keys,
      }),
    ).toEqual({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys });
    expect(
      parseSubscription({ endpoint: 'https://evil.example/x', keys }),
    ).toBeNull();
    expect(
      parseSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/x',
        keys: { ...keys, auth: '<script>' },
      }),
    ).toBeNull();
    expect(
      parseSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/x' }),
    ).toBeNull();
    expect(parseSubscription(null)).toBeNull();
  });
});

describe('POS push config and payload', () => {
  it('is off unless all VAPID settings are present and the subject is mailto or https', () => {
    expect(pushConfig({})).toBeNull();
    expect(
      pushConfig({ VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'k' }),
    ).toBeNull();
    expect(
      pushConfig({
        VAPID_PUBLIC_KEY: 'p',
        VAPID_PRIVATE_KEY: 'k',
        VAPID_SUBJECT: 'ops@example.com',
      }),
    ).toBeNull();
    expect(
      pushConfig({
        VAPID_PUBLIC_KEY: 'p',
        VAPID_PRIVATE_KEY: 'k',
        VAPID_SUBJECT: 'mailto:ops@example.com',
      }),
    ).toEqual({
      publicKey: 'p',
      privateKey: 'k',
      subject: 'mailto:ops@example.com',
    });
  });

  it('keeps the payload small and links a confirmed payment to its receipt', () => {
    const payload = JSON.parse(
      pushPayload({
        _id: new Types.ObjectId(),
        createdAt: new Date(),
        sourceKey: 's',
        kind: 'payment-confirmed',
        title: 'x'.repeat(500),
        reference: 'SALE 1',
        audience: { kind: 'till', hubId: 'h', tillId: 't' },
      }),
    );
    expect(payload.title).toHaveLength(120);
    expect(payload).toMatchObject({
      kind: 'payment-confirmed',
      url: '/history/SALE%201',
      tag: 'payment-confirmed:SALE 1',
    });
  });

  it('shows a payment review rejection with its reason and opens the sale to resend', () => {
    const base = { _id: new Types.ObjectId(), createdAt: new Date(), sourceKey: 's', reference: 'SALE-2',
      audience: { kind: 'till' as const, hubId: 'h', tillId: 't' } };
    const rejected = JSON.parse(pushPayload({ ...base, kind: 'payment-review-rejected', title: 'Payment rejected', message: 'No transfer found' }));
    expect(rejected).toMatchObject({ url: '/history?review=SALE-2', body: 'Ref SALE-2 · No transfer found' });
    const cancelled = JSON.parse(pushPayload({ ...base, kind: 'payment-review-cancelled', title: 'Sale cancelled', message: 'Never paid' }));
    expect(cancelled).toMatchObject({ url: '/history', body: 'Ref SALE-2 · Never paid' });
  });
});

type Row = Record<string, any>;
/** A tiny in-memory stand-in for the three collections PosPush touches. */
function fakeDb(data: Record<string, Row[]>) {
  const matches = (row: Row, query: Row): boolean =>
    Object.entries(query).every(([key, cond]) => {
      if (key === '$or') return (cond as Row[]).some((q) => matches(row, q));
      const value = row[key];
      if (
        cond &&
        typeof cond === 'object' &&
        !(cond instanceof Types.ObjectId) &&
        !(cond instanceof Date)
      ) {
        if ('$exists' in cond) return (value !== undefined) === cond.$exists;
        if ('$ne' in cond) return value !== cond.$ne;
        if ('$gte' in cond) return value >= cond.$gte;
      }
      return String(value) === String(cond);
    });
  const collection = (name: string) => {
    const rows = (data[name] ??= []);
    return {
      createIndex: async () => 'ok',
      find: (query: Row) => {
        const cursor = {
          limit: () => cursor,
          project: () => cursor,
          toArray: async () => rows.filter((row) => matches(row, query)),
        };
        return cursor;
      },
      findOneAndUpdate: async (query: Row, update: Row) => {
        const row = rows.find((r) => matches(r, query));
        if (!row) return null;
        Object.assign(row, update.$set);
        return row;
      },
      updateOne: async (query: Row, update: Row) => {
        let row = rows.find((r) => matches(r, query));
        if (!row)
          rows.push(
            (row = {
              _id: new Types.ObjectId(),
              ...query,
              ...update.$setOnInsert,
            }),
          );
        Object.assign(row!, update.$set);
      },
      deleteOne: async (query: Row) => {
        const index = rows.findIndex((r) => matches(r, query));
        if (index >= 0) rows.splice(index, 1);
      },
    };
  };
  return { collection } as never;
}

describe('PosPush.sendNotice', () => {
  const vapid = webpush.generateVAPIDKeys();
  const env = {
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:ops@example.com',
  };
  const hub = new Types.ObjectId();
  const hubId = String(hub);
  const keys = { p256dh: 'k', auth: 'a' };
  let data: Record<string, Row[]>;
  let sent: string[];
  let failWith: Record<string, number>;

  const service = (environment: NodeJS.ProcessEnv = env) => {
    const push = new PosPush(fakeDb(data), environment);
    push.useSender(async (sub) => {
      if (failWith[sub.endpoint])
        throw Object.assign(new Error('push'), {
          statusCode: failWith[sub.endpoint],
        });
      sent.push(sub.endpoint);
    });
    return push;
  };
  const sub = (name: string, extra: Row) => ({
    _id: new Types.ObjectId(),
    endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
    keys,
    hubId,
    ...extra,
  });
  const notice = (extra: Row) => {
    const row = {
      _id: new Types.ObjectId(),
      sourceKey: String(Math.random()),
      title: 'Payment confirmed',
      createdAt: new Date(),
      ...extra,
    };
    data.pos_live_notices.push(row);
    return String(row._id);
  };

  beforeEach(() => {
    sent = [];
    failWith = {};
    data = {
      pos_live_notices: [],
      pos_devices: [
        { hub, device_id: 'till-1' },
        { hub, device_id: 'till-2' },
        { hub, device_id: 'till-old', revoked: true },
      ],
      pos_push_subscriptions: [
        sub('till-1', {
          deviceId: 'till-1',
          userId: 'cashier-a',
          role: 'cashier',
        }),
        sub('till-2', {
          deviceId: 'till-2',
          userId: 'manager-b',
          role: 'manager',
        }),
        sub('till-old', {
          deviceId: 'till-old',
          userId: 'manager-c',
          role: 'manager',
        }),
      ],
    };
  });

  it('pushes a till notice to that till only, and never twice', async () => {
    const id = notice({
      kind: 'payment-confirmed',
      reference: 'R1',
      audience: { kind: 'till', hubId, tillId: 'till-1' },
    });
    const push = service();
    expect(await push.sendNotice(id)).toMatchObject({
      sent: 1,
      skipped: false,
    });
    expect(sent).toEqual(['https://fcm.googleapis.com/fcm/send/till-1']);
    expect(await push.sendNotice(id)).toMatchObject({ sent: 0, skipped: true });
    expect(sent).toHaveLength(1);
  });

  it('pushes a review notice to managers on active tills at the location', async () => {
    const id = notice({
      kind: 'payment-review',
      audience: { kind: 'location-role', hubId, role: 'pos-admin' },
    });
    expect(await service().sendNotice(id)).toMatchObject({ sent: 1 });
    expect(sent).toEqual(['https://fcm.googleapis.com/fcm/send/till-2']);
  });

  it('removes subscriptions the push service reports as gone, and keeps others on transient errors', async () => {
    data.pos_push_subscriptions.push(
      sub('till-1b', {
        deviceId: 'till-1',
        userId: 'cashier-a',
        role: 'cashier',
      }),
    );
    failWith['https://fcm.googleapis.com/fcm/send/till-1'] = 410;
    failWith['https://fcm.googleapis.com/fcm/send/till-1b'] = 500;
    const id = notice({
      kind: 'payment-confirmed',
      audience: { kind: 'till', hubId, tillId: 'till-1' },
    });
    expect(await service().sendNotice(id)).toMatchObject({
      sent: 0,
      removed: 1,
      failed: 1,
    });
    const left = data.pos_push_subscriptions.map((row) => row.endpoint);
    expect(left).not.toContain('https://fcm.googleapis.com/fcm/send/till-1');
    expect(left).toContain('https://fcm.googleapis.com/fcm/send/till-1b');
  });

  it('removes 404 subscriptions and stored endpoints that are no longer allowed', async () => {
    failWith['https://fcm.googleapis.com/fcm/send/till-1'] = 404;
    data.pos_push_subscriptions.push({
      ...sub('x', { deviceId: 'till-1', userId: 'cashier-a', role: 'cashier' }),
      endpoint: 'https://169.254.169.254/x',
    });
    const id = notice({
      kind: 'payment-confirmed',
      audience: { kind: 'till', hubId, tillId: 'till-1' },
    });
    expect(await service().sendNotice(id)).toMatchObject({
      sent: 0,
      removed: 2,
    });
    expect(sent).toEqual([]);
    expect(
      data.pos_push_subscriptions.filter((row) => row.deviceId === 'till-1'),
    ).toHaveLength(0);
  });

  it('does nothing when VAPID is not configured or the notice is stale', async () => {
    const id = notice({
      kind: 'payment-confirmed',
      audience: { kind: 'till', hubId, tillId: 'till-1' },
    });
    expect(await service({}).sendNotice(id)).toMatchObject({ skipped: true });
    const stale = notice({
      kind: 'payment-confirmed',
      createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      audience: { kind: 'till', hubId, tillId: 'till-1' },
    });
    expect(await service().sendNotice(stale)).toMatchObject({ skipped: true });
    expect(sent).toEqual([]);
  });

  it('moves a browser subscription to the cashier who signed in last', async () => {
    const push = service();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/till-1';
    await push.subscribe(
      { sub: 'cashier-z', hubId, deviceId: 'till-1', role: 'cashier' },
      { endpoint, keys },
    );
    const rows = data.pos_push_subscriptions.filter(
      (row) => row.endpoint === endpoint,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: 'cashier-z', deviceId: 'till-1' });
  });
});

describe('PosPush to the Android app (FCM)', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const fcmEnv = {
    FCM_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 'salesos-pos-test',
      client_email: 'push@salesos-pos-test.iam.gserviceaccount.com',
      private_key: pem,
    }),
  };
  const vapid = webpush.generateVAPIDKeys();
  const webEnv = {
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:ops@example.com',
  };
  const hub = new Types.ObjectId();
  const hubId = String(hub);
  let data: Record<string, Row[]>;
  let sent: { token: string; message: FcmMessage }[];
  let web: string[];
  let failWith: Record<string, { status: number; fcmCode?: string }>;

  const service = (environment: NodeJS.ProcessEnv = fcmEnv) => {
    const push = new PosPush(fakeDb(data), environment);
    push.useFcmSender((token, message) => {
      if (failWith[token])
        return Promise.reject(
          Object.assign(new Error('fcm_send_failed'), failWith[token]),
        );
      sent.push({ token, message });
      return Promise.resolve();
    });
    push.useSender((sub) => {
      web.push(sub.endpoint);
      return Promise.resolve();
    });
    return push;
  };
  const device = (token: string, extra: Row) => ({
    _id: new Types.ObjectId(),
    token,
    hubId,
    ...extra,
  });
  const notice = (extra: Row) => {
    const row = {
      _id: new Types.ObjectId(),
      sourceKey: String(Math.random()),
      title: 'Payment confirmed',
      createdAt: new Date(),
      ...extra,
    };
    data.pos_live_notices.push(row);
    return String(row._id);
  };
  const tillNotice = (tillId: string) =>
    notice({
      kind: 'payment-confirmed',
      reference: 'R1',
      audience: { kind: 'till', hubId, tillId },
    });

  beforeEach(() => {
    sent = [];
    web = [];
    failWith = {};
    data = {
      pos_live_notices: [],
      pos_devices: [
        { hub, device_id: 'till-1' },
        { hub, device_id: 'till-2' },
        { hub, device_id: 'till-old', revoked: true },
      ],
      pos_push_subscriptions: [
        {
          _id: new Types.ObjectId(),
          endpoint: 'https://fcm.googleapis.com/fcm/send/web-till-1',
          keys: { p256dh: 'k', auth: 'a' },
          hubId,
          deviceId: 'till-1',
          userId: 'cashier-a',
          role: 'cashier',
        },
      ],
      [POS_PUSH_DEVICES]: [
        device('token-till-1', {
          deviceId: 'till-1',
          userId: 'cashier-a',
          role: 'cashier',
        }),
        device('token-till-2', {
          deviceId: 'till-2',
          userId: 'manager-b',
          role: 'manager',
        }),
        device('token-till-old', {
          deviceId: 'till-old',
          userId: 'manager-c',
          role: 'manager',
        }),
      ],
    };
  });

  it('turns on with FCM alone and pushes to that till once', async () => {
    const push = service();
    expect(push.enabled).toBe(true);
    expect(push.webEnabled).toBe(false);
    expect(push.androidEnabled).toBe(true);
    const id = tillNotice('till-1');
    expect(await push.sendNotice(id)).toMatchObject({ sent: 1 });
    expect(await push.sendNotice(id)).toMatchObject({ skipped: true });
    expect(sent.map((s) => s.token)).toEqual(['token-till-1']);
    expect(web).toEqual([]);
    expect(sent[0].message).toMatchObject({
      title: 'Payment confirmed',
      body: 'Ref R1',
      tag: 'payment-confirmed:R1',
      data: { id, kind: 'payment-confirmed', url: '/history/R1' },
      ttlSeconds: 3600,
      highPriority: true,
    });
  });

  it('sends to browsers and Android tills together when both are configured', async () => {
    const id = tillNotice('till-1');
    expect(
      await service({ ...webEnv, ...fcmEnv }).sendNotice(id),
    ).toMatchObject({ sent: 2 });
    expect(web).toEqual(['https://fcm.googleapis.com/fcm/send/web-till-1']);
    expect(sent.map((s) => s.token)).toEqual(['token-till-1']);
  });

  it('leaves Android tills alone when only browser push is configured', async () => {
    await service(webEnv).sendNotice(tillNotice('till-1'));
    expect(sent).toEqual([]);
    expect(web).toHaveLength(1);
  });

  it('reaches managers on active tills only', async () => {
    const id = notice({
      kind: 'payment-review',
      audience: { kind: 'location-role', hubId, role: 'pos-admin' },
    });
    await service().sendNotice(id);
    expect(sent.map((s) => s.token)).toEqual(['token-till-2']);
  });

  it('removes unregistered tokens and keeps tokens on other errors', async () => {
    data[POS_PUSH_DEVICES].push(
      device('token-till-1b', {
        deviceId: 'till-1',
        userId: 'cashier-a',
        role: 'cashier',
      }),
    );
    failWith['token-till-1'] = { status: 404, fcmCode: 'UNREGISTERED' };
    failWith['token-till-1b'] = { status: 400, fcmCode: 'INVALID_ARGUMENT' };
    expect(await service().sendNotice(tillNotice('till-1'))).toMatchObject({
      sent: 0,
      removed: 1,
      failed: 1,
    });
    const left = data[POS_PUSH_DEVICES].map((row) => row.token);
    expect(left).not.toContain('token-till-1');
    expect(left).toContain('token-till-1b');
  });

  it('moves a token to the cashier who signed in last, and unregisters within the location', async () => {
    const push = service();
    await push.registerDevice(
      { sub: 'cashier-z', hubId, deviceId: 'till-1', role: 'cashier' },
      'token-till-1',
    );
    const rows = data[POS_PUSH_DEVICES].filter(
      (row) => row.token === 'token-till-1',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: 'cashier-z', platform: 'android' });

    await push.unregisterDevice(
      { sub: 'x', hubId: String(new Types.ObjectId()), role: 'cashier' },
      'token-till-1',
    );
    expect(data[POS_PUSH_DEVICES].some((r) => r.token === 'token-till-1')).toBe(
      true,
    );
    await push.unregisterDevice(
      { sub: 'x', hubId, role: 'cashier' },
      'token-till-1',
    );
    expect(data[POS_PUSH_DEVICES].some((r) => r.token === 'token-till-1')).toBe(
      false,
    );
  });

  it('sends personal notices at normal priority', () => {
    expect(
      fcmMessage({
        _id: new Types.ObjectId(),
        createdAt: new Date(),
        sourceKey: 's',
        kind: 'personal',
        title: 'Hello',
        audience: { kind: 'user', userId: 'u' },
      }).highPriority,
    ).toBe(false);
  });
});

describe('processEvent with push', () => {
  const eventId = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const noticeId = String(new Types.ObjectId());
  const job = {
    id: `${eventId}-0`,
    name: liveNoticeEvent,
    data: { eventId, generation: 0 },
    attemptsMade: 0,
  } as never;
  const outbox = (pending: boolean) =>
    ({
      findOne: () => ({
        lean: async () =>
          pending
            ? { eventId, generation: 0, type: liveNoticeEvent, noticeId }
            : null,
      }),
      updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
    }) as never;
  beforeEach(() =>
    jest.spyOn(console, 'error').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  it('completes the event when the push fails', async () => {
    const box: any = outbox(true);
    const push = jest.fn(async () => {
      throw new Error('push down');
    });
    await expect(
      processEvent(box, job, async () => 1, push),
    ).resolves.toBeUndefined();
    expect(push).toHaveBeenCalledWith(noticeId);
    expect(box.updateOne).toHaveBeenCalled();
  });

  it('does not push again for an event that was already completed', async () => {
    const push = jest.fn(async () => undefined);
    await processEvent(outbox(false), job, async () => 1, push);
    expect(push).not.toHaveBeenCalled();
  });
});
