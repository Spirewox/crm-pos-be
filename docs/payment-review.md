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
    amount_kobo: number,             // always the amount due now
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
