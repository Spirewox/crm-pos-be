import { allocateFifoCapped } from './fifo';
import { approvalCheck, cashierCheck, offlinePayments, offlineTotals, priceCheck, shortfallCheck, totalCheck, OFFLINE_SIGN_IN_MS } from './offline-sale';

describe('offline sales: capped FIFO', () => {
  const older = { id: 'a', batchNumber: 'OLD', date: '2026-01-01', quantityRemaining: 3, unitCost: 10 };
  const newer = { id: 'b', batchNumber: 'NEW', date: '2026-02-01', quantityRemaining: 5, unitCost: 20 };
  it('takes the oldest batch first, like an online sale', () => {
    expect(allocateFifoCapped([newer, older], 5)).toEqual({
      allocations: [
        { batch_number: 'OLD', quantity: 3, unit_cost: 10, stock_log_id: 'a' },
        { batch_number: 'NEW', quantity: 2, unit_cost: 20, stock_log_id: 'b' },
      ],
      shortfall: 0,
    });
  });
  it('never refuses: what the batches cannot give is the shortfall, and no batch goes below zero', () => {
    const { allocations, shortfall } = allocateFifoCapped([older, newer], 11);
    expect(allocations.map((a) => a.quantity)).toEqual([3, 5]);
    expect(shortfall).toBe(3);
  });
  it('treats a negative balance as empty and reports everything as short when there are no batches', () => {
    expect(allocateFifoCapped([{ ...older, quantityRemaining: -2 }], 1)).toEqual({ allocations: [], shortfall: 1 });
    expect(allocateFifoCapped([], 2.5).shortfall).toBe(2.5);
    expect(() => allocateFifoCapped([older], 0)).toThrow(/Quantity/);
  });
});

describe('offline sales: checks', () => {
  it('flags line prices more than 1 kobo off the server price', () => {
    expect(priceCheck([{ name: 'Panla', saleUnit: 'Kg', tillUnitPriceKobo: 150_001, serverUnitPriceKobo: 150_000 }])).toBeNull();
    const check = priceCheck([
      { name: 'Panla', saleUnit: 'Kg', tillUnitPriceKobo: 150_000, serverUnitPriceKobo: 160_000 },
      { name: 'Eggs', saleUnit: 'Crate', tillUnitPriceKobo: 400_000, serverUnitPriceKobo: 400_000 },
    ]);
    expect(check?.reason).toBe('offline_price_difference');
    expect(check?.items).toEqual([{ label: 'Panla (per Kg)', till: '₦1,500.00', server: '₦1,600.00' }]);
  });
  it('flags a total that does not add up from the lines', () => {
    expect(totalCheck({ claimedTotalKobo: 1000, computedTotalKobo: 1001 })).toBeNull();
    expect(totalCheck({ claimedTotalKobo: 900, computedTotalKobo: 1000 })?.reason).toBe('offline_price_difference');
  });
  it('flags an inactive or moved cashier, and an offline sign-in over 3 days old', () => {
    const recordedAt = new Date('2026-12-18T12:00:00Z');
    expect(cashierCheck({ name: 'Ada', active: true, atOutlet: true, signInMode: 'offline', lastOnlineSignIn: new Date(+recordedAt - OFFLINE_SIGN_IN_MS + 60_000), recordedAt })).toBeNull();
    expect(cashierCheck({ name: 'Ada', active: true, atOutlet: true, signInMode: 'online', recordedAt })).toBeNull();
    const old = cashierCheck({ name: 'Ada', active: true, atOutlet: true, signInMode: 'offline', lastOnlineSignIn: new Date(+recordedAt - 4 * 86_400_000), recordedAt });
    expect(old?.reason).toBe('offline_cashier');
    expect(old?.items[0].server).toMatch(/4 days before the sale/);
    const inactive = cashierCheck({ name: 'Ada', active: false, atOutlet: false, recordedAt });
    expect(inactive?.items.map((i) => i.server)).toEqual(['Deactivated', 'Not assigned to this outlet']);
  });
  it('flags a discount above the maximum, and an approval the server cannot verify', () => {
    const base = { lineDiscounts: [{ name: 'Panla', grossKobo: 10_000, discountKobo: 1_000 }], orderDiscountKobo: 0, afterLinesKobo: 9_000 };
    expect(approvalCheck(base)).toBeNull();
    expect(approvalCheck({ ...base, approval: { approverId: 'm', discountKobo: 1_000 }, approver: { name: 'Bayo', active: true, atOutlet: true, canApprove: true } })).toBeNull();
    expect(approvalCheck({ ...base, lineDiscounts: [{ name: 'Panla', grossKobo: 10_000, discountKobo: 6_000 }] })?.items[0].label).toBe('Panla discount');
    const bad = approvalCheck({ ...base, approval: { approverId: 'c', discountKobo: 500 }, approver: { name: 'Ada', active: false, atOutlet: true, canApprove: false } });
    expect(bad?.reason).toBe('offline_approval');
    expect(bad?.items.map((i) => i.server)).toEqual(['Deactivated', 'Cannot approve discounts', 'Sale discount ₦10.00']);
    expect(approvalCheck({ ...base, approval: { approverId: 'x' }, approver: null })?.items[0].server).toBe('Unknown staff member');
  });
  it('lists the products that ran short', () => {
    expect(shortfallCheck([{ name: 'Panla', quantity: 0, unit: 'Carton' }])).toBeNull();
    expect(shortfallCheck([{ name: 'Panla', quantity: 1.5, unit: 'Carton' }])?.items[0].till).toBe('Sold 1.5 Carton more');
  });
  it('works out totals as /pos/sales/quote does (VAT included)', () => {
    expect(offlineTotals([{ unitPriceKobo: 10_750, qty: 2, discountKobo: 500 }], 1000, 7.5, true)).toEqual({ subtotal: 21_500, discount: 1_500, afterLines: 21_000, tax: 1_395, total: 20_000 });
    expect(offlineTotals([{ unitPriceKobo: 10_000, qty: 1, discountKobo: 0 }], 0, 7.5, false).total).toBe(10_750);
  });
});

describe('offline sales: payments (phase 4)', () => {
  it('reads cash only as one confirmed amount for the whole total', () => {
    expect(offlinePayments([{ method: 'Cash', amount: 5_000, tendered: 6_000 }], 5_000)).toEqual({ cashKobo: 5_000, reviews: [] });
    expect(offlinePayments(undefined, 5_000)).toEqual({ cashKobo: 5_000, reviews: [] });
  });
  it('splits cash and transfer/card: cash covers what the reviewed payments do not', () => {
    const read = offlinePayments([{ method: 'Cash', amount: 2_000 }, { method: 'Card', amount: 3_000, reference: ' POS-1 ', clientSubmissionId: 'c1' },
      { method: 'Transfer', amount: 1_000, photoRef: 'file:///photo.jpg', clientSubmissionId: 't1' }], 6_000);
    expect(read).toEqual({ cashKobo: 2_000, reviews: [
      { method: 'Card', amountKobo: 3_000, reference: 'POS-1', clientSubmissionId: 'c1', hasPhoto: false },
      { method: 'Transfer', amountKobo: 1_000, clientSubmissionId: 't1', hasPhoto: true },
    ] });
  });
  it('refuses what a till cannot take offline', () => {
    const error = (payments: unknown[], total = 5_000) => (offlinePayments(payments, total) as { error?: string }).error;
    expect(error([{ method: 'Credit', amount: 5_000 }])).toMatch(/cash, transfer or card/);
    expect(error([{ method: 'Moniepoint', amount: 5_000 }])).toMatch(/cash, transfer or card/);
    expect(error([{ method: 'Transfer', amount: 5_000, clientSubmissionId: 'a' }])).toMatch(/reference or a receipt photo/);
    expect(error([{ method: 'Transfer', amount: 5_000, reference: 'R' }])).toMatch(/clientSubmissionId/);
    expect(error([{ method: 'Transfer', amount: 0, reference: 'R', clientSubmissionId: 'a' }])).toMatch(/amount/);
    expect(error([{ method: 'Transfer', amount: 6_000, reference: 'R', clientSubmissionId: 'a' }])).toMatch(/more than the sale total/);
    expect(error([{ method: 'Card', amount: 1, reference: 'R', clientSubmissionId: 'a' }, { method: 'Card', amount: 1, reference: 'S', clientSubmissionId: 'a' }])).toMatch(/share/);
  });
});
