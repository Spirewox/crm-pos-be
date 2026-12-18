# Event relay and worker

The POS backend owns the shared `event_outbox` collection for the initial
diagnostic event. The existing API has no Redis dependency at startup. The
relay and worker use the same MongoDB connection selection as the POS API.
Use a MongoDB replica set, Node.js 22 or later, and separate Redis instances
for production and non-production. Use persistent Redis with `noeviction`.
Restrict access to Redis and use `rediss://` with managed credentials where
available.

The events relay and worker, and the payment relay and worker, run inside the
POS API service. Do not deploy them as separate services. See
[Run the processors in the POS API service](#run-the-processors-in-the-pos-api-service).

Build with `pnpm build`. These commands remain for operators:

- `pnpm events:relay` and `pnpm events:worker` run the same processors as
  standalone processes. Use them only as a temporary fallback while embedded
  mode is turned off. Never run them alongside the embedded processors.
- `pnpm events:smoke <hub-id>` saves a diagnostic for an existing hub or RSP. Check
  for `event_persisted`, `event_dispatched`, and `event_completed` using the
  correlation ID in the first log line.
- `pnpm events:replay <hub-id> <event-id>` retries a failed event for that exact
  location. It atomically advances the event generation. A stale job from an
  older generation cannot complete a replay.

Smoke and replay commands are for operators with access to the selected
environment and its database credentials. The CLI does not grant application
roles or provide a user-facing replay endpoint. Use a staging hub or RSP for
verification.

A publisher must write the outbox row using the same MongoDB transaction
and session as its business mutation. The event and correlation IDs are
UUIDs. The relay sends only the event ID and generation to Redis. The worker
loads the current record from MongoDB and fences its completion by status,
generation, and originating location. Each new job type must put its business
effect and its completion marker in one MongoDB transaction or use a durable
idempotency key at the destination.

After a dispatch attempt, the relay revisits an unfinished event after ten
seconds. A relay or Redis outage leaves the event in MongoDB. When Redis
returns, missing jobs are re-created. BullMQ retries transient processing
errors up to five attempts. Once the relay observes a failed job, it records
the failure and a generation-specific cleanup marker in MongoDB before
removing the Redis job. The relay retries cleanup across restarts and replays.
Alert on failed events
and prolonged pending events. Keep MongoDB outbox records for replay and
diagnostics under the application retention policy.

Set `EVENT_LOG_LEVEL=debug` to show processing and stale delivery decisions.
Errors use stable codes and job references so database and Redis exception
contents cannot expose credentials or provider data.

## Local integration check

Set `EVENT_TEST_REDIS_BINARY` to a local `redis-server` executable and optionally
set `MONGOMS_SYSTEM_BINARY` to a compatible `mongod` executable. After the build,
run `node --test test/event-infrastructure.cjs`. The test starts a disposable
MongoDB replica set and a Redis server bound to a random localhost port.

## Payment reconciliation

The standard checkout keeps verified webhooks in `pos_webhook_inbox` and
payment check schedules in `pos_payment_attempts`. The payment relay rebuilds
BullMQ jobs from these collections and schedules status checks up to 15 seconds
ahead. Redis jobs contain only the Mongo record ID. The worker rechecks the
stored schedule and claims the Mongo lease before processing. A leased record
becomes eligible again after its lease expires, including after a worker crash.
The provider transaction and checkout guards still govern financial changes.

The API defaults to `POS_PAYMENT_RECONCILIATION_MODE=legacy`. To cut over:

1. Deploy the new code to every API replica with the default mode, with
   `EVENT_REDIS_URL` and `POS_EMBED_PAYMENTS=true` set. The payment relay and
   worker run inside the API and start only in BullMQ mode.
2. Move every API replica to `POS_PAYMENT_RECONCILIATION_MODE=bullmq`. Confirm
   legacy replicas have drained before BullMQ replicas take traffic, so that the
   two modes never reconcile at the same time.
   Webhooks remain durable during the gap. In BullMQ mode, the checkout refresh
   endpoint reads current state while the worker owns provider status checks.
3. Check an accepted webhook audit record's exchange ID against the worker
   correlation ID. Check due work and provider audit rows before scaling workers.
   The same status reconciliation also recovers queued attempts abandoned before
   their synchronous initial dispatch began.
4. To roll back, restore API replicas to `legacy`. This also stops the
   embedded payment relay and worker. Drain BullMQ replicas before legacy
   replicas take traffic. Existing Mongo leases expire naturally. Keep
   `POS_PAYMENT_WORKER_ENABLED=true` on whichever reconciliation path is active.

Existing checkout settlement, provider credentials, legacy Squad transfers,
and explicit manual payment confirmation continue through their existing handlers.

## Outbound provider requests

Deploy the Phase 6 API and PWA with `POS_PAYMENT_DISPATCH_MODE=inline`.
Once the embedded BullMQ payment relay and worker are running (check
`GET /health/background-jobs`), set
`POS_PAYMENT_DISPATCH_MODE=bullmq` on all POS API replicas while retaining
`POS_PAYMENT_RECONCILIATION_MODE=bullmq`. The dispatch flag only takes effect
in BullMQ reconciliation mode. The API returns the persisted attempt and
reference immediately. The PWA shows that the request is queued until the
payment worker claims it.

The Mongo attempt and terminal lock are committed before any outbound request.
The relay reconstructs dispatch jobs after Redis downtime. Claiming changes
the attempt to pending before calling the provider. After an ambiguous response
or worker crash, reconciliation checks the original reference and never repeats
the provider initiation automatically. A Squad result without independently
verified payable amount or fees remains held for review if money arrives.
At claim time the worker rechecks the staff assignment, active location, till
enrollment, provider flags and Moniepoint account and terminal mapping.
An ineligible or already closed checkout cannot send a queued request. Staff
can cancel a checkout with only unsent queued attempts and release its stock
and terminal locks. Once an attempt is claimed, cancellation remains blocked
until the payment outcome is known. Claimed attempts reconcile by the original
reference even after a provider is disabled or a terminal mapping changes.

To roll back dispatch only, restore `POS_PAYMENT_DISPATCH_MODE=inline` and keep
the BullMQ reconciliation relay and worker running. Existing queued attempts
still dispatch from Mongo and pending attempts still reconcile by reference.
Use the separate reconciliation rollback procedure above only if changing
`POS_PAYMENT_RECONCILIATION_MODE` too.

## Live tills and notifications

After deploying the CRM ticket route and the POS gateway, enable
`POS_LIVE_ENABLED=true` on the POS API service. Configure
`POS_LIVE_CRM_ORIGINS` and `POS_FE_ORIGIN` with exact browser origins. Point the
CRM API's `POS_LIVE_URL` at `wss://<pos-api>/pos/live` and enable
`NEXT_PUBLIC_POS_LIVE_ENABLED=true` for the till frontend build.
Turn on the embedded event processors (`POS_EMBED_EVENTS=true`) so
notifications publish across API replicas.
All participating processes must use the same CRM/POS MongoDB and event Redis
for their environment.

The CRM endpoint creates a 30-second one-use socket ticket after checking the
session. It grants dashboard access only to users with `view_pos` and the
locations they can read, including permitted child RSPs. Till authentication
uses the current PIN session and active assignment. Credentials travel in the
first WebSocket frame, outside URLs. The gateway refreshes authentication after
five minutes. Heartbeats run every 15 seconds and dashboard presence expires
after 45 seconds. The CRM refreshes the authoritative snapshot every 30 seconds,
including shift or payment changes made while a till is offline. Only coarse
activity transitions are retained.

Notices are saved together with an outbox record in the source transaction.
The Redis broadcast contains the notice ID and MongoDB holds the audience and
display fields. Reconnecting clients fetch their most recent 50 eligible
notices. The three recipient types are:

- `till` uses the originating checkout's `hubId` and `tillId`.
- `location-role` uses the review's `hubId` and the `pos-admin` role.
- `user` uses the authenticated account's exact MongoDB ID. Import or export
  completion producers can persist `kind: personal` with their saved
  requester ID and an operation-specific source key.

Keep source keys stable for retries. Store a notice in `pos_live_notices` and
its `notification.ready.v1` outbox event with `noticeId` in the same source
transaction. Payment confirmation tones require an explicit browser gesture.
The till uses a shared IndexedDB claim to play each live notice once across
tabs. Recovered notices appear in the notification list silently.
The till restores its existing receipt polling notices when the Redis
subscription drops or heartbeat acknowledgements stop. Visual notices remain
available when the browser denies access to notification storage.

## Browser push notifications

Tills that opt in also get each new live notice as a system notification,
including when the POS app is closed. This is standard Web Push with VAPID
(`web-push`), no Firebase.

Configure the POS API service, which also runs the events worker, with:

| Variable | Meaning |
| --- | --- |
| `VAPID_PUBLIC_KEY` | POS public key, served by `GET /pos/push/key` |
| `VAPID_PRIVATE_KEY` | POS private key. Keep it secret |
| `VAPID_SUBJECT` | `mailto:` or `https://` contact for the push services |

Push is off unless all three are set. POS must use its **own** VAPID pair,
generated with `npx web-push generate-vapid-keys`. Do not reuse the Sales OS
(CRM) keys: each backend keeps its own queue, notices and push setup, and
rotating one app's keys must not break the other's subscriptions. Rotating the
POS pair invalidates existing subscriptions; tills re-subscribe on the next
sign-in, after a cashier already granted permission.

Endpoints (PIN session required, except the key):

- `GET /pos/push/key` returns `{ enabled, publicKey }`.
- `POST /pos/push/subscribe` with the browser's `PushSubscription` JSON binds
  that browser to the signed-in cashier, till and location in
  `pos_push_subscriptions` (unique per endpoint). Signing in as another
  cashier on the same till moves the subscription over.
- `POST /pos/push/unsubscribe` with `{ endpoint }` removes it.

Only browser push-service hosts are accepted as endpoints, over https with no
custom port: `fcm.googleapis.com`, `push.services.mozilla.com`,
`notify.windows.com`, `push.apple.com` and their subdomains. This keeps the
worker from sending requests to arbitrary or internal URLs.

The embedded events worker pushes after it publishes a `notification.ready.v1` notice
to the live channel. Recipients follow the live socket rules for tills:
`till` notices go to that till, `location-role` notices to manager sessions on
tills at that location, `personal` notices to the user's subscriptions.
Subscriptions on revoked tills are skipped. Each notice is claimed once with
`pushedAt` on `pos_live_notices`, so redelivery or a replayed event never
pushes it twice, and notices older than one hour are not pushed. Push is best
effort: a failure is logged as `pos_push_failed` and never fails the event.
Subscriptions the push service reports as gone (404/410) are deleted.

## Android POS app (crm-pos-mobile)

The Android app is a native client, not a browser page, so three things differ
from the web till:

- **Live socket.** Upgrades to `/pos/live` are accepted from the browser
  origins above, from `POS_LIVE_APP_ORIGINS` (default `salesos-pos://app`,
  which the app sends), and from clients that send no `Origin` at all. A web
  page always sends its origin, so this does not let other sites in; every
  socket must still authenticate with a till PIN token for a registered,
  unrevoked device (`isAllowedLiveOrigin` in `src/pos/live-gateway.ts`).
- **Push.** The app has no service worker, so it uses Firebase Cloud Messaging
  instead of Web Push. `src/events/fcm.ts` signs a service-account JWT and
  sends through the FCM HTTP v1 API (no Firebase SDK). Set
  `FCM_SERVICE_ACCOUNT` to the service-account JSON from the Firebase console
  (raw or base64) on the POS API service. Web Push and FCM are
  independent: either, both or neither may be configured.
  - `GET /pos/push/key` adds `fcm: true` when Android push is on.
  - `POST /pos/push/fcm/register` with `{ token }` (PIN session on an
    enrolled till) binds the app's FCM token to that cashier, till and location
    in `pos_push_devices` (unique per token; the last cashier to sign in owns
    it). `POST /pos/push/fcm/unregister` with `{ token }` removes it.
  - `sendNotice` sends each notice to both channels with the same audience,
    revoked-till, claim-once and one-hour rules as browser push. Tokens FCM
    reports as unregistered are deleted; other errors are logged as
    `pos_push_failed` and the token is kept.
- **Versions.** `GET /pos/app/android` returns `minVersionCode`,
  `latestVersionCode`, `latestVersionName`, `updateUrl`, `apkSha256`,
  `apkSizeBytes` and `downloadUrl` from `POS_ANDROID_*`;
  `GET /pos/app/android/download` redirects to the APK. Raise the minimum
  when an API change would break older builds. See
  [android-app-updates.md](android-app-updates.md) for how to publish a build.

Passkeys need no code change: add the app's origin
(`android:apk-key-hash:<base64url of the signing certificate SHA-256>`) to
`POS_ORIGIN` alongside the web origin, and publish
`/.well-known/assetlinks.json` on the `POS_RP_ID` domain.

## Run the processors in the POS API service

The POS service that runs `start:prod` is the only service. It runs the API
and all background processors. On it, set:

- `EVENT_REDIS_URL`.
- `POS_EMBED_EVENTS=true` for the events relay and worker.
- `POS_EMBED_PAYMENTS=true` for the payment relay and worker. These run only
  with `POS_PAYMENT_RECONCILIATION_MODE=bullmq`, and
  `POS_PAYMENT_WORKER_ENABLED=false` still turns them off.

Every API replica runs its own copy. The queues, job IDs and Mongo leases make
that safe.

The processors share the API's Mongo connection and keep their current queue
names, job IDs and retry behaviour. `GET /health/background-jobs` shows processor
lifecycle and Redis connectivity. Verify POS event delivery and payment
reconciliation on staging, including a restart with work queued. For the
cutover, stop the matching standalone processors before enabling embedded
mode. If needed, disable the embedded flags and restart the standalone commands
against the same MongoDB and Redis.
