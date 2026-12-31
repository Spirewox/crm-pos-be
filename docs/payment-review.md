# Payment review

When a Moniepoint request isn't paid and the customer pays some other way by **transfer, card or other**, the till can't confirm the money itself. The cashier sends the payment for review, giving a reference, a photo of the receipt, or both. Reviewers in the CRM check the money arrived and then approve, reject or cancel. **Cash** is still confirmed on the till straight away (`POST /pos/checkouts/:id/confirm-received`).

The customer leaves with the goods. The till prints a receipt marked **PAYMENT UNDER REVIEW**. The stock stays held (`reservation_state: 'held'`) until the review is approved or the sale is cancelled. No CRM `Sale` exists until approval.

The POS backend and the CRM backend share one MongoDB database but never call each other. They talk through fields on `pos_checkouts` and through `crm_event_outbox`.

## Data: `pos_checkouts`

`status` gains `'payment_review'`.

```ts
payment_review: {
  state: 'waiting' | 'deciding' | 'rejected' | 'approved' | 'cancelled',
  opened_at: Date, updated_at: Date,
  submissions: [{
    id: string,                      // uuid
    client_submission_id: string,    // till-made, makes the submit request safe to retry
    method: 'Transfer' | 'Card' | 'Other',
    amount_kobo: number,             // this part (split payments); before them, the amount due now
    reference?: string, note?: string,
    photo_key?: string, photo_type?: 'image/jpeg' | 'image/png' | 'image/webp',
    submitted_by: ObjectId, submitted_by_name: string, submitted_at: Date,
    decision?: 'approved' | 'rejected' | 'cancelled',
    decision_reason?: string,
    decided_by?: ObjectId | null, decided_by_name?: string, decided_at?: Date,
  }],
  // Set by the CRM while state is 'deciding'; applied and removed by the POS worker.
  decision?: { action: 'approve' | 'reject' | 'cancel', submission_id: string, reason?: string,
               by: ObjectId, by_name: string, at: Date },
  error?: string,                    // last time a decision could not be applied (state goes back to 'waiting')
}
```

Every submission needs a reference or a photo, or both. Only the last submission is ever open.

### State machine

| From | Event | To | Who |
|---|---|---|---|
| checkout `awaiting`/`review` | till submits | `payment_review`, state `waiting` | till |
| state `rejected` | till submits again | state `waiting` (new submission) | till |
| state `waiting` | reviewer decides | state `deciding` + `decision` | CRM (guarded update) |
| state `deciding`, approve | worker completes the sale | checkout `completed`, state `approved` | POS worker |
| state `deciding`, reject | worker | state `rejected` (checkout stays `payment_review`, stock held) | POS worker |
| state `deciding`, cancel | worker releases stock | checkout `cancelled`, `reservation_state: 'released'`, state `cancelled` | POS worker |
| any open state | Moniepoint pays after all | checkout `completed`, state `approved`, reason "Moniepoint confirmed the payment", `decided_by: null` | POS webhook/poll |

If the worker can't apply a decision, the state goes back to `waiting` and `payment_review.error` is set. For example, an approval fails when the stock reservation needs reconciliation.

### CRM decision write

The CRM must use one guarded update so two reviewers can't both decide:

```js
updateOne(
  { _id, status: 'payment_review', 'payment_review.state': 'waiting',
    'payment_review.submissions': { $elemMatch: { id: submissionId, decision: { $exists: false } } } },
  { $set: { 'payment_review.state': 'deciding', 'payment_review.updated_at': now,
            'payment_review.decision': { action, submission_id: submissionId, reason, by, by_name, at: now } },
    $unset: { 'payment_review.error': '' } })
```

If nothing matches, return 409 "Someone already decided this payment". Rules:
- The reviewer needs `review_payments` and must be able to see the checkout's hub.
- Reject and cancel need a reason.
- Nobody can decide a submission they made themselves, unless they are a company admin.

The POS worker applies the decision within about a second. While the state is `deciding`, the CRM shows "Applying…".

## Receipt photos

Photos are stored in the same private bucket as product images, using the `CRM_SPACE_ENDPOINT`, `CRM_SPACE_KEY_ID`, `CRM_SPACE_KEY` and `SPACE_BUCKET_NAME` variables. The key is `pos-payment-receipts/<checkout id>/<submission id>.<jpg|png|webp>`. The till sends the photo inside the submit request, which accepts JPEG, PNG or WebP up to 5 MB. The CRM streams photos through its own authenticated endpoint and never exposes a bucket URL.

## Till API (crm-pos-be)

- `POST /pos/checkouts/:id/payment-review`: a `multipart/form-data` request with the fields `clientSubmissionId`, `method` (`Transfer`|`Card`|`Other`), `amountKobo`, `reference?`, `note?`, and an optional file `photo`. It returns the checkout view, and repeating the same `clientSubmissionId` returns it unchanged. It's allowed when the checkout is `awaiting`/`review` with `dueKobo > 0`, or `payment_review` in state `rejected`. A Moniepoint attempt still pending is not closed: if it pays later, it completes the sale.
- `POST /pos/checkouts/:id/confirm-received`: now accepts `actualMethod: 'Cash'` only. Other methods return 400 "Send card, transfer and other payments for review".
- The checkout view gains:
  - `paymentReview: { state, error, submissions: [{ id, method, amountKobo, reference, note, hasPhoto, submittedAt, submittedByName, decision, decisionReason, decidedAt, decidedByName }] } | null`
  - `canSubmitForReview: boolean`
  - `canConfirmReceived`, which now means cash only.
  - `receipt`, which is the provisional receipt (`status: 'payment_review'`) until approval.
- `GET /pos/checkouts?paymentReview=open`: checkouts in `payment_review` with state `waiting`, `deciding` or `rejected`. A cashier sees their own, a manager sees the whole hub. Same view shape, at most 100. The till uses it for its "Waiting for review" list and for the warning when closing a shift.
- Approved checkouts show up in `GET /pos/checkouts?completedSince=`, like any completed sale.

### Till live notices (`pos_live_notices`)

| kind | when | title | message |
|---|---|---|---|
| `payment-confirmed` | approved | "Payment confirmed" | — |
| `payment-review-rejected` | rejected | "Payment rejected" | reviewer's reason |
| `payment-review-cancelled` | cancelled | "Sale cancelled" | reviewer's reason |

The audience is the till that made the sale (`{ kind: 'till', hubId, tillId }`), and `reference` is the `client_sale_id`. Notices now carry an optional `message`. The till shows a rejection as a pop-up with the reason and a button that opens the sale so the cashier can resubmit.

## CRM notification (`crm_event_outbox`)

On each submission the POS backend writes:

```js
{ type: 'pos.payment_review.submitted.v1',
  dedupeKey: `pos-payment-review:<checkout id>:<submission id>`,
  payload: { checkout_id, submission_id, hub, client_sale_id, customer_name, cashier_name, submitted_by,
             method, amount_kobo, has_photo, has_reference, resubmission } }
```

The CRM notifies everyone with `review_payments` who can see that hub (type `payment_review`), with the wording "A sale was flagged for payment reconciliation".

## Moniepoint button lock (both tills)

Each attempt in the checkout view now includes `createdAt`. While any Moniepoint attempt is `queued`, `pending` or `unknown` and was created less than 5 minutes ago, **Pay with Moniepoint** and "Send another payment request" are disabled. The till shows a countdown such as "Waiting for the customer to pay on the terminal · 4:12". The button comes back as soon as the attempt fails or is paid, or once the 5 minutes run out. After that, the backend's existing duplicate-payment warning still applies.

## Split payments (specs/pos-split-payments.md)

One checkout can be paid in parts, in any order, until the parts add up to `due_kobo` (the amount to collect now: the whole sale, a partial-credit sale's upfront amount, or a repayment). The maths is in `src/pos/payment-parts.ts`.

### Parts

`pos_checkouts.parts` (unset on checkouts made before split payments; those are read as one part):

```ts
{ id, client_part_id?, method: 'Cash' | 'Transfer' | 'Card' | 'Other', channel: 'manual' | 'moniepoint' | 'review',
  amount_kobo, status: 'confirmed' | 'pending' | 'under_review' | 'rejected' | 'cancelled',
  reference?, attempt_id?, review_submission_id?, account?, reason?, confirmed_at?, confirmed_by?, confirmed_by_name?, note? }
```

- **Cash** (`confirm-received` with `amountKobo` and `clientPartId`): a confirmed part.
- **Review** (`payment-review`): an `under_review` part; its submission has `part_id`. Approval confirms the part, rejection marks it `rejected` (only that part reopens), cancel cancels the sale.
- **Moniepoint** (`payment-attempts` with optional `amountKobo`, default what's still to pay): a live attempt (`queued`, `pending`, `unknown`, `review`) holds its amount and shows as a `pending` part. When Moniepoint pays, a confirmed part with `attempt_id` is stored. Cash or a review part may take over a live attempt when the customer paid another way (`superseded_attempts`); if that attempt pays after all while the other part is still under review, Moniepoint settles it, as before.

`paid` = confirmed parts, `held` = pending + under review, `remaining = due − paid − held`. Every new part must be more than zero and no more than `remaining` (plus live Moniepoint attempts it takes over). The view adds `parts`, `paidKobo`, `heldKobo` and `remainingKobo`; `canConfirmReceived` and `canSubmitForReview` mean "money can still be taken".

### Status

- The checkout stays `awaiting` while money is still to be collected, even with a part under review. It goes to `payment_review` once nothing is left to collect and a part is with the reviewers (stock still held), and stays there after a rejection.
- It completes when the confirmed parts add up to `due_kobo`. The sale's `payments` are the confirmed parts (`[{ method, amount (naira), reference, channel, confirmed_by, confirmed_by_name, at }]`, a card is `POS`); `payment_type` is the one method or `'Mixed'`. A repayment adds one credit payment per part and lowers the credit by the total.
- More than one submission can be open at once. `payment_review.state` is `waiting` while any is undecided, `rejected` while a rejected part is still to pay, otherwise `approved` (or `cancelled`).
- **CRM decision write:** the guard becomes `status: { $in: ['awaiting', 'review', 'payment_review'] }` with the chosen submission undecided; the worker applies decisions on checkouts in any of those statuses.
- The cashier can't cancel once any part is confirmed or under review.
- Receipts list one payment per part; a part still under review carries `status: 'under_review'`. A receipt with more than one part has `receiptPayment.provider: 'split'`.

### Cash to give back

When a reviewer cancels a sale that already has confirmed parts, the POS worker writes one record per checkout to `pos_cash_to_give_back` for the CRM's refund process:

```ts
{ checkout, hub, client_sale_id, kind, customer, customer_name, cashier, cashier_name, total_kobo, amount_kobo,
  parts: [{ method, channel, amount_kobo, reference, confirmed_at, confirmed_by_name }],
  cancelled_by, cancelled_by_name, reason, status: 'open' | 'given_back', created_at, updated_at,
  given_back_by?, given_back_by_name?, given_back_at?, given_back_note? }   // the given_back fields are set by the CRM
```

### Overpaid cash, transfer or card (specs/pos-overpayment.md)

Customers often pay a round figure a little over what they owe. A cash part (`confirm-received`) or a review part (`payment-review`) may be up to
₦1,000 (`OVERPAY_CAP_KOBO`) more than what's still to pay, after taking over any live Moniepoint request. More is
refused with "That's more than ₦1,000.00 over the ₦X still to pay. Check the amount." Moniepoint
charges the exact amount. For cash, the amount is what the cashier kept after giving any change.

- The part's and the submission's `amount_kobo` is what counts towards the sale; `overpaid_kobo` is the extra.
  The customer sent the two together. `due_kobo`, the sale's `payments`, `payment_type` and `amount_paid` never
  include it. The view's parts and submissions carry `overpaidKobo`, a receipt payment carries `overpaid` (kobo), and
  the outbox event carries `overpaid_kobo`.
- A rejected part drops its overpayment with it.
- Credit repayments: the till collects at most what's owed, so a round figure over the debt is overpaid like on a
  sale. When the customer chose to repay less than they owe and sent a little more, approval puts the extra on the
  rest of that debt first (`extraToDebt`): `due_kobo`, `total_kobo` and the part grow by it, and only what's beyond
  the debt stays `overpaid_kobo`.
- Cash is confirmed at once, so its extra goes on the debt or on the list below straight away, with no
  `approved_by`; the part's `confirmed_by_name` is the cashier. It stays in the drawer, so the till adds it to
  the shift's expected cash.
- On approval the POS worker writes a `pos_cash_to_give_back` record with `origin: 'overpaid'` (one per checkout,
  `amount_kobo` adding up its overpaid parts; each part also has `sent_kobo`), `approved_by`, `approved_by_name`. The
  CRM closes it as given back or kept for the customer (`status: 'kept'`, a record only: no balance is created).
- A cancel record has `origin: 'cancelled'` (records from before this have none). If the sale is cancelled while an
  overpaid record is still open, that record is removed and the cancel record gives back everything sent, overpayment
  included.

## Unfinished checkouts

A customer can pay part of a split sale (cash, say) and leave. The cashier can't cancel once money is taken, so a
manager cancels it instead, with a reason:

- **At the till:** a hub manager calls `POST /pos/checkouts/:id/abandon` with `{ reason }`. `GET /pos/checkouts?unfinished=1`
  lists open checkouts that have a confirmed or rejected part. A manager sees the whole outlet; a cashier sees only their
  own, for the shift-close warning. Each row carries `unfinished: { stale, moniepointLive, canCancel, cancelRequested }`.
  `stale` means money was taken and the checkout is over 30 minutes old.
- **From the CRM:** a person with `review_payments` writes a guarded request, and the POS worker applies it on its next tick:

```js
pos_checkouts.updateOne(
  { _id, status: { $in: ['awaiting', 'review', 'payment_review'] }, abandon_request: { $exists: false } },
  { $set: { abandon_request: { by, by_name, reason, at } }, $unset: { abandon_error: '' } },
)
```

  If the worker refuses, it removes `abandon_request` and sets `abandon_error` with the reason. It refuses when a
  Moniepoint request is still live on the terminal, the sale completed meanwhile, or a reviewer is deciding a part.
  The CRM writes its own audit entry.

A cancel does what a reviewer cancel does:

- Parts under review and open submissions are cancelled.
- Confirmed parts go on `pos_cash_to_give_back`.
- Held stock is released and no sale is recorded.
- The till gets the `payment-review-cancelled` notice.
- `abandoned: { by, by_name, reason, source: 'till' | 'crm', at }` is set.
- A till cancel also writes `POS_CHECKOUT_CANCELLED` to the CRM's `auditlogs`.

Cancelling an already cancelled checkout changes nothing. While a Moniepoint request is pending, unknown or in
review, the cancel is refused: wait for it, which takes up to 5 minutes, or check the terminal.

### Balances left at the end of the day

A sale with part of the money taken and the rest never collected becomes **partial credit** once the day is over
(Lagos time), so it shows on the sales list and the customer is shown as owing the balance. The POS worker does it
on its tick (`convertUnpaidBalances`); `confirmation_source` is `day_end`.

- It covers sales made from 29 December 2026 (`DAY_END_CREDIT_FROM`); older ones are never converted.
  `POS_DAY_END_CREDIT_FROM` (`YYYY-MM-DD`) replaces that day; `off` turns the rule off.
- "The day" is the day of the last payment activity: a part approved this morning gives the cashier until tonight.
- The sale keeps its own date. The credit is due on the day it is recorded; a partial-credit sale keeps its agreed date.
- Left alone: sales with nothing paid, a part with the reviewers, a live Moniepoint request, a cancel in progress,
  credit repayments and offline sales.

### Status on the till's transaction list

`GET /pos/transactions` (and `/pos/transactions/:reference`) adds `payment` to checkout rows, so the till
can show one status badge: `{ dueKobo, paidKobo, split, reviewState, rejected, cancelled: { byName, reason } | null,
giveBackKobo, expired }`. `cancelled` comes from `abandoned` (manager or CRM cancel), the cancelling review
decision, or `cancelled_by_name` (a till cancel before any money was taken). `giveBackKobo` is the open
`pos_cash_to_give_back` amount. Legacy transfers get the same shape with `expired` set for expired requests.
The words and colours live in crm-pos-mobile `src/lib/checkout-status.ts` and sales-os `lib/checkout-status.ts`.

## Offline transfer and card payments (specs/pos-offline-phase-4-offline-transfer-card.md)

With the network down a till can take cash plus transfer/card payments, each with a reference and/or a
receipt photo. The customer leaves with the goods; the receipt says "Payment under review" and "Not yet synced".

- **Sale:** `POST /pos/offline-sales` takes `payments: [{ method: 'Cash', amount }, { method: 'Transfer' | 'Card', amount,
  reference?, hasPhoto, clientSubmissionId }]` (amounts in kobo). Credit and Moniepoint are refused, as is a transfer/card
  payment with neither reference nor photo or more transfer/card than the total; cash makes up the rest. The sale is
  recorded under phase 3 rules (stock taken at once, capped FIFO, checks). With a transfer/card payment it is `Pending`
  with `payment_under_review: true`, and `payments[]` lists every part (`status: 'under_review'` on the reviewed ones).
- **Checkout:** the same call opens a `pos_checkouts` row with `offline: { recorded_at, synced_at }`, `sale_id`,
  `reservation_state: 'consumed'` (nothing held) and no customer for a walk-in. Parts: one confirmed `Cash` part
  (`client_part_id` `<clientSaleId>:offline-cash`), one `under_review` part per transfer/card payment
  (`client_part_id` = its `clientSubmissionId`). Each has a submission made then, with `offline: true`, `recorded_at`
  and `photo_pending: true` when the till has a photo still to send. The answer carries `checkoutId`, `checkoutStatus` and
  `reviewSubmissions: [{ clientSubmissionId, submissionId }]`; a repeat returns the same. An online checkout already open
  under the same `clientSaleId` becomes this checkout: its hold is released and its open submissions are cancelled.
  Parts it already had confirmed stay (`offlineRest` in checkout.service.ts): the offline cash is cut to what was still to pay,
  and transfer/card payments that come to more than that are refused with a 400 (the till marks the sale as needing attention;
  nothing is recorded and the checkout stays as it was, for a manager to finish or cancel). Money is never counted twice.
- **Photo:** the till's outbox then sends `POST /pos/checkouts/:id/payment-review` (multipart, same `clientSubmissionId`,
  `photo`) with any PIN session on that till or the device sync token. It stores the photo once and clears
  `photo_pending`; repeats, and payments without a photo, change nothing. The till deletes its copy only after a 2xx.
  The device token can only do this, for payments taken offline on that till.
- **Decisions** are the usual ones. Approve confirms the part; once nothing is left the checkout completes and the
  existing sale becomes `Paid` (no second sale). Reject reopens that part and notifies the till; the cashier collects
  again online (cash, Moniepoint or a new review). Cancel (or a manager's/CRM's unfinished cancel) voids the sale
  (`cancelled: { by, by_name, reason, at }`), writes a `RETURN` stock log per batch it took, puts the batches' saved
  balances and the product's stock back, and lists the offline cash on cash to give back.
- The sale's `payments`, `payment_type`, `amount_paid` and status follow the checkout's parts after each change.
