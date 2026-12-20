import { lineKobo, roundKobo, toKobo } from './money';

describe('money in whole kobo', () => {
  it('prices a line to the whole kobo without float noise', () => {
    expect(380_000 * 1.1).not.toBe(418_000); // the float maths that refused a live checkout
    expect(lineKobo(380_000, 1.1)).toBe(418_000);
    for (const qty of [0.55, 1.15, 1.35, 2.05, 2.2, 2.3, 2.45]) expect(Number.isSafeInteger(lineKobo(380_000, qty))).toBe(true);
    expect(lineKobo(293_333, 0.15)).toBe(44_000); // 43999.95 rounds up
    expect(lineKobo(293_333, 2.5)).toBe(733_333); // half a kobo rounds away from zero
    expect(lineKobo('x', 2)).toBe(0);
  });

  it('turns naira into the right kobo', () => {
    expect(Math.round(1.005 * 100)).toBe(100); // the plain way loses a kobo
    expect(toKobo(1.005)).toBe(101);
    expect(toKobo(2933.33)).toBe(293_333);
    expect(toKobo(-1.005)).toBe(-101);
    expect(toKobo(undefined)).toBe(0);
    expect(toKobo('12.5')).toBe(1_250);
  });

  it('rounds a kobo share half away from zero and never gives -0', () => {
    expect(roundKobo(418_000.00000000006)).toBe(418_000);
    expect(roundKobo(0.5)).toBe(1);
    expect(roundKobo(-0.5)).toBe(-1);
    expect(Object.is(roundKobo(-0.2), 0)).toBe(true);
  });
});
