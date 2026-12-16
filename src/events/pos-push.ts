import webpush, { type PushSubscription, type RequestOptions } from 'web-push';
import { Types, type mongo } from 'mongoose';
import type { LiveNotice, NoticeAudience } from './live-notices';
import { eventLog } from './event-jobs';
import {
  createFcmSender,
  fcmConfig,
  isDeadTokenError,
  type FcmMessage,
  type FcmSender,
} from './fcm';

/** Browser push subscriptions, one per browser (endpoint), bound to a POS user and till. */
export const POS_PUSH_SUBSCRIPTIONS = 'pos_push_subscriptions';

/** Android POS app installs (Firebase registration tokens), one per token, bound to a POS user and till. */
export const POS_PUSH_DEVICES = 'pos_push_devices';

/**
 * Push services browsers actually use. The worker sends an HTTP request to the
 * subscription endpoint, so only these hosts are accepted (no arbitrary URLs).
 */
export const PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com', // Chrome, Edge (Chromium), Android
  'push.services.mozilla.com', // Firefox
  'notify.windows.com', // legacy Edge / Windows
  'push.apple.com', // Safari (web.push.apple.com)
];

export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password)
    return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

export type PushConfig = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

/** POS VAPID keys from env. Push is off unless all three are set. */
export function pushConfig(
  env: NodeJS.ProcessEnv = process.env,
): PushConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  if (!/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

const base64url = /^[A-Za-z0-9_-]+={0,2}$/;
export type SubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/** Returns the subscription when it is a well-formed browser subscription to an allowed push service. */
export function parseSubscription(body: unknown): SubscriptionInput | null {
  const value = body as {
    endpoint?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
  } | null;
  const p256dh = value?.keys?.p256dh;
  const auth = value?.keys?.auth;
  if (!isAllowedPushEndpoint(value?.endpoint)) return null;
  if (
    typeof p256dh !== 'string' ||
    p256dh.length > 200 ||
    !base64url.test(p256dh)
  )
    return null;
  if (typeof auth !== 'string' || auth.length > 100 || !base64url.test(auth))
    return null;
  return { endpoint: value.endpoint, keys: { p256dh, auth } };
}

/** Where a tap on the notification takes the till. */
export function noticeLink(notice: Pick<LiveNotice, 'kind' | 'reference'>) {
  if (notice.kind === 'payment-confirmed' && notice.reference)
    return `/history/${encodeURIComponent(notice.reference)}`;
  // The till opens the rejected sale so the cashier can send the payment again.
  if (notice.kind === 'payment-review-rejected' && notice.reference)
    return `/history?review=${encodeURIComponent(notice.reference)}`;
  if (notice.kind === 'payment-review-cancelled') return '/history';
  if (notice.kind === 'payment-review') return '/history';
  return '/sell';
}

/** What a notification shows and where it leads, shared by Web Push and FCM. */
export function noticeContent(notice: LiveNotice) {
  return {
    id: String(notice._id),
    kind: notice.kind,
    title: notice.title.slice(0, 120),
    body: [notice.reference ? `Ref ${notice.reference}` : '', notice.message || '']
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200),
    url: noticeLink(notice),
    tag: notice.reference
      ? `${notice.kind}:${notice.reference}`.slice(0, 120)
      : String(notice._id),
  };
}

/** What the POS service worker receives. Small: push payloads are limited to ~4 KB. */
export function pushPayload(notice: LiveNotice): string {
  return JSON.stringify(noticeContent(notice));
}

/** The same notice as an FCM message for the Android app; tapping it opens `data.url`. */
export function fcmMessage(notice: LiveNotice): FcmMessage {
  const { id, kind, title, body, url, tag } = noticeContent(notice);
  return {
    title,
    body,
    tag,
    data: { id, kind, url },
    ttlSeconds: pushMaxAgeMs / 1000,
    highPriority: notice.kind !== 'personal',
  };
}

/** Subscriptions that may receive a notice. Mirrors the till rules in live-gateway mayReceive. */
export function audienceFilter(audience: NoticeAudience) {
  if (audience.kind === 'user') return { userId: audience.userId };
  if (audience.kind === 'till')
    return { hubId: audience.hubId, deviceId: audience.tillId };
  return { hubId: audience.hubId, role: 'manager' as const };
}

export type Sender = (
  sub: PushSubscription,
  payload: string,
  options: RequestOptions,
) => Promise<unknown>;

export type StoredSubscription = {
  _id: Types.ObjectId;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userId: string;
  hubId: string;
  deviceId: string;
  role: 'cashier' | 'manager';
};

export type StoredDevice = {
  _id: Types.ObjectId;
  token: string;
  userId: string;
  hubId: string;
  deviceId: string;
  role: 'cashier' | 'manager';
};

export type PushActor = {
  sub: string;
  hubId: string;
  deviceId?: string;
  role: 'cashier' | 'manager';
};

/** A notice older than this is not pushed (for example after a late replay). Matches the push TTL. */
export const pushMaxAgeMs = 60 * 60_000;

export class PosPush {
  private readonly config: PushConfig | null;
  private send: Sender;
  private readonly fcmEnabled: boolean;
  private sendFcm: FcmSender;

  constructor(
    private readonly db: mongo.Db,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.config = pushConfig(env);
    const vapid = this.config && {
      subject: this.config.subject,
      publicKey: this.config.publicKey,
      privateKey: this.config.privateKey,
    };
    this.send = (sub, payload, options) =>
      webpush.sendNotification(sub, payload, {
        ...options,
        vapidDetails: vapid!,
      });
    const fcm = fcmConfig(env);
    this.fcmEnabled = fcm !== null;
    this.sendFcm = fcm
      ? createFcmSender(fcm)
      : () => Promise.reject(new Error('fcm_not_configured'));
  }

  /** Any push channel is configured, so notices should be pushed. */
  get enabled() {
    return this.webEnabled || this.fcmEnabled;
  }

  /** Browser push (VAPID) is configured. */
  get webEnabled() {
    return this.config !== null;
  }

  /** Android push (FCM) is configured. */
  get androidEnabled() {
    return this.fcmEnabled;
  }

  get publicKey() {
    return this.config?.publicKey ?? null;
  }

  /** For tests. */
  useSender(send: Sender) {
    this.send = send;
  }

  /** For tests. */
  useFcmSender(send: FcmSender) {
    this.sendFcm = send;
  }

  private get subscriptions() {
    return this.db.collection<StoredSubscription>(POS_PUSH_SUBSCRIPTIONS);
  }

  private get devices() {
    return this.db.collection<StoredDevice>(POS_PUSH_DEVICES);
  }

  async ensureIndexes() {
    await Promise.all([
      this.subscriptions.createIndex({ endpoint: 1 }, { unique: true }),
      this.subscriptions.createIndex({ userId: 1 }),
      this.subscriptions.createIndex({ hubId: 1, deviceId: 1 }),
      this.subscriptions.createIndex({ hubId: 1, role: 1 }),
      this.devices.createIndex({ token: 1 }, { unique: true }),
      this.devices.createIndex({ userId: 1 }),
      this.devices.createIndex({ hubId: 1, deviceId: 1 }),
      this.devices.createIndex({ hubId: 1, role: 1 }),
    ]);
  }

  /** Saves this browser's subscription for the signed-in cashier and till. A till that changes cashier moves over. */
  async subscribe(
    actor: PushActor,
    sub: SubscriptionInput,
    userAgent?: string,
  ) {
    if (!actor.deviceId) throw new Error('push_till_required');
    const now = new Date();
    await this.subscriptions.updateOne(
      { endpoint: sub.endpoint },
      {
        $set: {
          keys: sub.keys,
          userId: actor.sub,
          hubId: actor.hubId,
          deviceId: actor.deviceId,
          role: actor.role,
          user_agent: (userAgent ?? '').slice(0, 300),
          updatedAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
  }

  /** Any cashier on the same location's till may turn its notifications off. */
  async unsubscribe(actor: PushActor, endpoint: string) {
    await this.subscriptions.deleteOne({ endpoint, hubId: actor.hubId });
  }

  /** Saves the Android app's FCM token for the signed-in cashier and till, like `subscribe`. */
  async registerDevice(actor: PushActor, token: string) {
    if (!actor.deviceId) throw new Error('push_till_required');
    const now = new Date();
    await this.devices.updateOne(
      { token },
      {
        $set: {
          userId: actor.sub,
          hubId: actor.hubId,
          deviceId: actor.deviceId,
          role: actor.role,
          platform: 'android',
          updatedAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
  }

  async unregisterDevice(actor: PushActor, token: string) {
    await this.devices.deleteOne({ token, hubId: actor.hubId });
  }

  /**
   * Pushes a newly written notice to the browsers (Web Push) and Android tills
   * (FCM) that may see it. Each notice is
   * claimed once (`pushedAt`), so a redelivered or replayed event never pushes it
   * again. Best effort: the notice is already stored and on the live socket.
   * Subscriptions the push service reports as gone (404/410), and FCM tokens
   * reported as unregistered, are removed.
   */
  async sendNotice(noticeId: string) {
    const result = { sent: 0, removed: 0, failed: 0, skipped: false };
    if (!this.enabled || !Types.ObjectId.isValid(noticeId)) {
      result.skipped = true;
      return result;
    }
    const now = new Date();
    const notice = await this.db
      .collection<LiveNotice & { pushedAt?: Date }>('pos_live_notices')
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(noticeId),
          pushedAt: { $exists: false },
          createdAt: { $gte: new Date(now.getTime() - pushMaxAgeMs) },
        },
        { $set: { pushedAt: now } },
        { returnDocument: 'after' },
      );
    if (!notice) {
      result.skipped = true;
      return result;
    }
    const filter = audienceFilter(notice.audience);
    const none = <T>(): Promise<T[]> => Promise.resolve([]);
    const [subs, devices] = await Promise.all([
      this.webEnabled
        ? this.subscriptions
            .find(filter)
            .limit(200)
            .toArray()
            .then((rows) => this.onActiveTills<StoredSubscription>(rows))
        : none<StoredSubscription>(),
      this.fcmEnabled
        ? this.devices
            .find(filter)
            .limit(200)
            .toArray()
            .then((rows) => this.onActiveTills<StoredDevice>(rows))
        : none<StoredDevice>(),
    ]);
    const payload = pushPayload(notice);
    const message = fcmMessage(notice);
    const urgency = notice.kind === 'personal' ? 'normal' : 'high';
    await Promise.all([
      ...subs.map(async (sub) => {
        if (!isAllowedPushEndpoint(sub.endpoint)) {
          await this.subscriptions.deleteOne({ _id: sub._id });
          result.removed++;
          return;
        }
        try {
          await this.send({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
            TTL: pushMaxAgeMs / 1000,
            urgency,
            timeout: 5000,
          });
          result.sent++;
        } catch (error: unknown) {
          const status = (error as { statusCode?: number } | null)?.statusCode;
          if (status === 404 || status === 410) {
            await this.subscriptions
              .deleteOne({ _id: sub._id, endpoint: sub.endpoint })
              .catch(() => undefined);
            result.removed++;
          } else {
            result.failed++;
          }
        }
      }),
      ...devices.map(async (device) => {
        try {
          await this.sendFcm(device.token, message);
          result.sent++;
        } catch (error: unknown) {
          if (isDeadTokenError(error)) {
            await this.devices
              .deleteOne({ _id: device._id, token: device.token })
              .catch(() => undefined);
            result.removed++;
          } else {
            result.failed++;
          }
        }
      }),
    ]);
    if (result.failed)
      eventLog('warn', 'pos_push_failed', { count: result.failed });
    return result;
  }

  /** Drops subscriptions and app installs on tills that have been revoked. */
  private async onActiveTills<T extends { hubId: string; deviceId: string }>(
    subs: T[],
  ) {
    if (!subs.length) return subs;
    const tills = subs
      .filter((sub) => Types.ObjectId.isValid(sub.hubId))
      .map((sub) => ({
        hub: new Types.ObjectId(sub.hubId),
        device_id: sub.deviceId,
      }));
    if (!tills.length) return [];
    const active = await this.db
      .collection('pos_devices')
      .find({ $or: tills, revoked: { $ne: true } })
      .project<{ hub: Types.ObjectId; device_id: string }>({
        hub: 1,
        device_id: 1,
      })
      .toArray();
    const keys = new Set(
      active.map((row) => `${String(row.hub)}/${row.device_id}`),
    );
    return subs.filter((sub) => keys.has(`${sub.hubId}/${sub.deviceId}`));
  }
}
