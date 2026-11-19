import { Types } from 'mongoose';
import webpush from 'web-push';
import {
  isAllowedPushEndpoint,
  parseSubscription,
  PosPush,
  pushConfig,
  pushPayload,
} from './pos-push';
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
