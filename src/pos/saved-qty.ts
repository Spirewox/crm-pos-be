/**
 * Stock quantities are kept in whole hundredths (litres in whole thousandths). Ported from the CRM's
 * src/common/saved-qty.util.ts (fud-farmer-crm-be): keep the two the same, they share the stock records.
 * Adding and taking away raw decimals leaves noise (0.1 + 0.2 = 0.30000000000000004).
 */
function quantityScale(uom?: string | null): number {
  return /^(l|lit(er|re)s?)$/i.test(String(uom ?? '').trim()) ? 1000 : 100;
}

/** Convert at the boundary; arithmetic and comparisons use whole stock units. */
export function quantityUnits(value: unknown, uom?: string | null): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const units = Math.round(n * quantityScale(uom));
  if (!Number.isSafeInteger(units)) throw new RangeError('Stock quantity exceeds supported precision');
  return units === 0 ? 0 : units; // never -0
}

export function quantityFromUnits(units: number, uom?: string | null): number {
  return units / quantityScale(uom);
}

/** A quantity as it is stored on a stock log, sale line, hold or product counter. */
export function savedQty(value: unknown, uom?: string | null): number {
  return quantityFromUnits(quantityUnits(value, uom), uom);
}
