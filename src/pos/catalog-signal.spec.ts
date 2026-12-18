import { catalogHubFromChange, createCatalogSignal } from './catalog-signal';

const hub = '64b000000000000000000001';

describe('catalogue changed signal', () => {
  it('names the location when stock, price or a new product changes', () => {
    for (const field of [
      'current_stock',
      'reserved_stock',
      'base_selling_price',
      'is_active',
    ])
      expect(
        catalogHubFromChange({
          operationType: 'update',
          fullDocument: { hub },
          updateDescription: {
            updatedFields: { [field]: 1, updatedAt: new Date() },
          },
        }),
      ).toBe(hub);
    expect(
      catalogHubFromChange({ operationType: 'insert', fullDocument: { hub } }),
    ).toBe(hub);
    expect(
      catalogHubFromChange({
        operationType: 'update',
        fullDocument: { hub },
        updateDescription: { updatedFields: {}, removedFields: ['image_url'] },
      }),
    ).toBe(hub);
  });

  it('ignores changes the till does not show, and deletes that carry no location', () => {
    expect(
      catalogHubFromChange({
        operationType: 'update',
        fullDocument: { hub },
        updateDescription: {
          updatedFields: { updatedAt: new Date(), supplier_note: 'x' },
        },
      }),
    ).toBeNull();
    expect(
      catalogHubFromChange({ operationType: 'delete', fullDocument: null }),
    ).toBeNull();
  });

  it('sends one message per location per quiet window', () => {
    jest.useFakeTimers();
    try {
      const emit = jest.fn();
      const signal = createCatalogSignal(emit, 3000);
      signal.changed(hub);
      signal.changed(hub);
      signal.changed('other');
      expect(emit).not.toHaveBeenCalled();
      jest.advanceTimersByTime(3000);
      expect(emit.mock.calls).toEqual([[hub], ['other']]);
      signal.changed(hub);
      signal.stop();
      jest.advanceTimersByTime(3000);
      expect(emit).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
