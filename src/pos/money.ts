/**
 * Money is kept in whole kobo. Ported from the CRM's src/common/money.util.ts (fud-farmer-crm-be).
 *
 * Float maths leaves noise that a plain Math.round does not always remove: 380000 * 1.1 is
 * 418000.00000000006 (not a whole kobo, so a checkout for 1.1 kg at N3,800 was refused), and
 * 1.005 * 100 is 100.49999999999999 (rounds to the wrong kobo). Each helper first trims the value
 * to 15 significant digits, which drops that noise, then rounds half away from zero.
 */

/** A kobo value (possibly with float noise or a fraction) rounded to a whole kobo. */
export function roundKobo(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  const rounded = Math.sign(n) * Math.round(Number(Math.abs(n).toPrecision(15)));
  return rounded === 0 ? 0 : rounded; // never -0
}

/** Whole kobo for a naira value. Non-numbers count as 0. */
export function toKobo(naira: unknown): number {
  const n = Number(naira);
  if (!Number.isFinite(n) || n === 0) return 0;
  return roundKobo(Number((n * 100).toPrecision(15)));
}

/** A line's price: unit price (kobo) x quantity, to the whole kobo. */
export function lineKobo(unitPriceKobo: unknown, quantity: unknown): number {
  return roundKobo((Number(unitPriceKobo) || 0) * (Number(quantity) || 0));
}
