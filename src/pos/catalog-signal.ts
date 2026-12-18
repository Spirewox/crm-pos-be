/**
 * "Catalogue changed" signal for the till's live socket.
 *
 * The Z92 till no longer downloads the whole catalogue every 30 seconds. It
 * downloads it on start, on its refresh icon, on reconnect, and when the live
 * socket sends `{ type: 'catalog-changed' }` for its location. The gateway
 * watches the `products` collection (the CRM and this API both write it) and
 * sends that message, at most once per `quietMs` per location, when a field the
 * till's catalogue shows has changed.
 */

/** Product fields that the till's catalogue (`PosService.catalog`) is built from. */
export const CATALOG_FIELDS = [
  'sku',
  'name',
  'category',
  'unit_of_measure',
  'current_stock',
  'reserved_stock',
  'base_selling_price',
  'image_url',
  'carton_price',
  'carton_weight',
  'avg_unit_cost',
  'hub',
  'is_active',
] as const;

export type ProductChange = {
  operationType?: string;
  /** `hub` is an ObjectId from MongoDB (a string in tests). */
  fullDocument?: { hub?: { toHexString(): string } | string } | null;
  updateDescription?: {
    updatedFields?: Record<string, unknown>;
    removedFields?: string[];
  };
};

/**
 * The location whose till catalogue a product change affects, or null when the
 * change touches nothing the till shows (e.g. only `updatedAt`).
 */
export function catalogHubFromChange(change: ProductChange): string | null {
  // Deletes carry no document, so no location: products are deactivated, not deleted.
  const raw = change.fullDocument?.hub;
  if (!raw) return null;
  const hub = typeof raw === 'string' ? raw : raw.toHexString();
  if (['insert', 'replace'].includes(change.operationType ?? '')) return hub;
  if (change.operationType !== 'update') return null;
  const touched = [
    ...Object.keys(change.updateDescription?.updatedFields ?? {}),
    ...(change.updateDescription?.removedFields ?? []),
  ];
  const fields: readonly string[] = CATALOG_FIELDS;
  return touched.some((path) => fields.includes(path.split('.')[0]))
    ? hub
    : null;
}

/**
 * Coalesces changes per location: the first change for a location is sent
 * after `quietMs`, and further changes in that window ride along with it, so a
 * busy hour of sales sends one message per window, not one per sale.
 */
export function createCatalogSignal(
  emit: (hubId: string) => void,
  quietMs = 3000,
) {
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    changed(hubId: string) {
      if (waiting.has(hubId)) return;
      waiting.set(
        hubId,
        setTimeout(() => {
          waiting.delete(hubId);
          emit(hubId);
        }, quietMs),
      );
    },
    stop() {
      for (const timer of waiting.values()) clearTimeout(timer);
      waiting.clear();
    },
  };
}
