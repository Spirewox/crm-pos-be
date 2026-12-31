import { allParts, fitPart, fitPartWithExtra, OVERPAY_CAP_KOBO, partTotals, partsView, receiptPayments, salePaymentType, storedParts, type PaymentPart } from './payment-parts';

const part = (over: Partial<PaymentPart>): PaymentPart => ({ id: Math.random().toString(36), method: 'Cash', channel: 'manual', amount_kobo: 0, status: 'confirmed', ...over });

describe('split payment parts', () => {
  it('works out paid, held and still to pay', () => {
    const parts = [part({ amount_kobo: 3000 }), part({ method: 'Transfer', channel: 'review', amount_kobo: 2000, status: 'under_review' }),
      part({ method: 'Transfer', channel: 'review', amount_kobo: 9000, status: 'rejected' }),
      part({ method: 'Transfer', channel: 'moniepoint', amount_kobo: 1000, status: 'pending', attempt_id: 'a1' })];
    expect(partTotals(10000, parts)).toEqual({ paidKobo: 3000, heldKobo: 3000, remainingKobo: 4000, replaceableKobo: 1000 });
  });

  it('refuses a part of nothing or more than what is still to pay', () => {
    const parts = [part({ amount_kobo: 6000 })];
    expect(fitPart(10000, parts, 0, true)).toEqual({ ok: false, reason: 'Enter an amount greater than zero' });
    expect(fitPart(10000, parts, 4001, true)).toMatchObject({ ok: false, reason: expect.stringContaining('₦40.00 still to pay') });
    expect(fitPart(10000, parts, 4000, true)).toEqual({ ok: true, replace: [] });
    expect(fitPart(10000, [part({ amount_kobo: 10000 })], 1, true)).toEqual({ ok: false, reason: 'Nothing is left to pay on this sale' });
  });

  it('lets cash or review take over live Moniepoint requests, newest first and only as many as needed', () => {
    const parts = [part({ amount_kobo: 2000 }),
      part({ channel: 'moniepoint', method: 'Transfer', status: 'pending', amount_kobo: 3000, attempt_id: 'old' }),
      part({ channel: 'moniepoint', method: 'Transfer', status: 'pending', amount_kobo: 5000, attempt_id: 'new' })];
    expect(fitPart(10000, parts, 4000, true)).toEqual({ ok: true, replace: ['new'] });
    expect(fitPart(10000, parts, 8000, true)).toEqual({ ok: true, replace: ['new', 'old'] });
    expect(fitPart(10000, parts, 4000, false).ok).toBe(false);
    expect(fitPart(10000, parts, 8001, true).ok).toBe(false);
  });

  it('reads a checkout from before split payments as its one part', () => {
    expect(storedParts({ status: 'awaiting', due_kobo: 5000 })).toEqual([]);
    const reviewing = storedParts({ status: 'payment_review', due_kobo: 5000, payment_review: { submissions: [
      { id: 's1', method: 'Card', amount_kobo: 5000, decision: 'rejected' }, { id: 's2', method: 'Transfer', amount_kobo: 5000 }] } });
    expect(reviewing.map(p => [p.method, p.status])).toEqual([['Card', 'rejected'], ['Transfer', 'under_review']]);
    const paid = storedParts({ status: 'completed', due_kobo: 5000, settled_attempt: 'a1', receipt: { payments: [{ method: 'Transfer', amount: 5000 }] } });
    expect(paid).toMatchObject([{ method: 'Transfer', channel: 'moniepoint', amount_kobo: 5000, status: 'confirmed', attempt_id: 'a1' }]);
    expect(storedParts({ status: 'completed', due_kobo: 0, receipt: { payments: [{ method: 'Credit', amount: 5000 }] } })).toEqual([]);
  });

  it('adds live Moniepoint attempts as pending parts, except replaced or already counted ones', () => {
    const row = { due_kobo: 9000, parts: [part({ channel: 'moniepoint', method: 'Transfer', amount_kobo: 1000, attempt_id: 'paid' })], superseded_attempts: ['gone'] };
    const attempts = [{ _id: 'live', status: 'pending', amount_kobo: 4000 }, { _id: 'gone', status: 'unknown', amount_kobo: 4000 },
      { _id: 'paid', status: 'review', amount_kobo: 1000 }, { _id: 'failed', status: 'failed', amount_kobo: 4000 }];
    expect(allParts(row, attempts).map(p => [p.attempt_id, p.status])).toEqual([['paid', 'confirmed'], ['live', 'pending']]);
  });

  it('names a sale paid more than one way Mixed, and keeps one method as it was', () => {
    expect(salePaymentType([{ method: 'Cash' }, { method: 'Cash' }])).toBe('Cash');
    expect(salePaymentType([{ method: 'Card' }])).toBe('POS');
    expect(salePaymentType([{ method: 'Cash' }, { method: 'Transfer' }, { method: 'Credit' }])).toBe('Mixed');
    expect(salePaymentType([{ method: 'Credit' }])).toBeUndefined();
  });

  it('puts confirmed and under-review parts on the receipt, then any credit', () => {
    const parts = [part({ amount_kobo: 3000 }), part({ method: 'Card', channel: 'review', amount_kobo: 2000, status: 'under_review', reference: 'R1' }),
      part({ method: 'Transfer', channel: 'review', amount_kobo: 2000, status: 'rejected' })];
    expect(receiptPayments(parts, 5000).map(({ partId: _, ...p }) => p)).toEqual([
      { method: 'Cash', amount: 3000 }, { method: 'Card', amount: 2000, reference: 'R1', status: 'under_review' }, { method: 'Credit', amount: 5000 }]);
  });
});

describe('transfer and card overpayment (specs/pos-overpayment.md)', () => {
  it('accepts a review part over what is still to pay, counting only what is owed', () => {
    // Mrs Atilola: ₦14,666.65 sale, ₦1,700 cash, ₦13,000 sent by transfer.
    const parts = [part({ amount_kobo: 170000 })];
    expect(fitPartWithExtra(1466665, parts, 1300000)).toEqual({ ok: true, replace: [], countedKobo: 1296665, overpaidKobo: 3335 });
  });

  it('is just a normal part when the amount fits', () => {
    expect(fitPartWithExtra(10000, [part({ amount_kobo: 6000 })], 4000)).toEqual({ ok: true, replace: [], countedKobo: 4000, overpaidKobo: 0 });
  });

  it(`refuses more than ${OVERPAY_CAP_KOBO / 100} naira over`, () => {
    const parts = [part({ amount_kobo: 6000 })];
    expect(fitPartWithExtra(10000, parts, 4000 + OVERPAY_CAP_KOBO)).toMatchObject({ ok: true, countedKobo: 4000, overpaidKobo: OVERPAY_CAP_KOBO });
    expect(fitPartWithExtra(10000, parts, 4001 + OVERPAY_CAP_KOBO)).toMatchObject({ ok: false, reason: expect.stringContaining('₦1,000.00 over') });
  });

  it('refuses any amount when nothing is left to pay, and nothing at all', () => {
    expect(fitPartWithExtra(10000, [part({ amount_kobo: 10000 })], 500)).toEqual({ ok: false, reason: 'Nothing is left to pay on this sale' });
    expect(fitPartWithExtra(10000, [], 0)).toEqual({ ok: false, reason: 'Enter an amount greater than zero' });
  });

  it('takes over every live Moniepoint request before counting money as overpaid', () => {
    const parts = [part({ amount_kobo: 2000 }),
      part({ channel: 'moniepoint', method: 'Transfer', status: 'pending', amount_kobo: 3000, attempt_id: 'old' }),
      part({ channel: 'moniepoint', method: 'Transfer', status: 'pending', amount_kobo: 5000, attempt_id: 'new' })];
    expect(fitPartWithExtra(10000, parts, 8500)).toEqual({ ok: true, replace: ['new', 'old'], countedKobo: 8000, overpaidKobo: 500 });
  });

  it('shows the overpaid amount on the part and on the receipt line', () => {
    const overpaid = part({ method: 'Transfer', channel: 'review', amount_kobo: 4000, overpaid_kobo: 500, status: 'under_review' });
    expect(partsView([overpaid])[0]).toMatchObject({ amountKobo: 4000, overpaidKobo: 500 });
    expect(receiptPayments([overpaid], 0)[0]).toMatchObject({ amount: 4000, overpaid: 500 });
    expect(receiptPayments([part({ amount_kobo: 4000 })], 0)[0]).not.toHaveProperty('overpaid');
  });
});
