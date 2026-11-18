import { describe, expect, it, beforeAll } from 'vitest';
import fc from 'fast-check';
import {
  Money,
  Quantity,
  configureMoney,
  convertSettle,
  currencyOf,
  documentTotals,
  lineTotal,
  toBase,
} from './index.js';

/**
 * Property tests (M0.9.1 verify step). There is NO floating-point input in
 * this file by construction: fast-check builds every decimal amount from
 * INTEGERS composed into decimal strings (Pure integer math — a binary64
 * double can never creep in through generation).
 */

const TEST_CONFIG = {
  base: { code: 'KWD', decimals: 3 },
  secondary: { code: 'USD', decimals: 2 },
};

/** Integer-part/fraction string for `scale` decimals, from ONE integer. */
function scaledString(scale: 2 | 3): fc.Arbitrary<{ value: string; units: number }> {
  return fc.integer({ min: -100_000_000_000, max: 100_000_000_000 }).map((n) => {
    const abs = Math.abs(n);
    const unitFactor = 10 ** scale;
    const sign = n < 0 ? '-' : '';
    return {
      value: `${sign}${Math.trunc(abs / unitFactor)}.${String(abs % unitFactor).padStart(scale, '0')}`,
      units: n,
    };
  });
}

/** Money of the CONFIGURED pair, at its currency scale, strings only. */
function arbMoney(currency: 'KWD' | 'USD'): fc.Arbitrary<Money> {
  return scaledString(currency === 'KWD' ? 3 : 2).map(
    (raw) => new Money(raw.value, currency),
  );
}

/** Positive decimal fx rates as strings ("R"/"R.ddd"), no float involved. */
describe('money properties', () => {
  beforeAll(() => {
    configureMoney(TEST_CONFIG);
  });

  it('add is commutative and stays at the currency scale', () => {
    fc.assert(
      fc.property(arbMoney('KWD'), arbMoney('KWD'), (a, b) => {
        expect(a.add(b).equals(b.add(a))).toBe(true);
        expect(a.add(b).toString()).toBe(b.add(a).toString());
        const scaleCheck = a.add(b).amount.toDecimalPlaces(3).eq(a.add(b).amount);
        expect(scaleCheck).toBe(true); // invariant: rounding identified
      }),
    );
  });

  it('(a − b) + b returns a, exactly', () => {
    fc.assert(
      fc.property(arbMoney('KWD'), arbMoney('KWD'), (a, b) => {
        expect(a.subtract(b).add(b).equals(a)).toBe(true);
      }),
    );
  });

  it('add and subtract throw on a currency mismatch, every time', () => {
    fc.assert(
      fc.property(arbMoney('KWD'), arbMoney('USD'), (kwd, usd) => {
        expect(() => kwd.add(usd)).toThrow(/cannot add KWD and USD/);
        expect(() => usd.add(kwd)).toThrow(/cannot add USD and KWD/);
        expect(() => kwd.subtract(usd)).toThrow(
          /cannot subtract KWD and USD/,
        );
      }),
    );
  });

  it('lineTotal distributes over add for integer quantities', () => {
    // Integer quantity with in-scale prices: every product stays in scale,
    // so distributivity is EXACT — rounding must never introduce drift here.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        arbMoney('USD'),
        arbMoney('USD'),
        (q, a, b) => {
          const quantity = new Quantity(q);
          expect(
            lineTotal(quantity, a.add(b)).equals(
              lineTotal(quantity, a).add(lineTotal(quantity, b)),
            ),
          ).toBe(true);
        },
      ),
    );
  });

  it('documentTotals accumulates the (round) line sum', () => {
    fc.assert(
      fc.property(fc.array(arbMoney('USD'), { maxLength: 12 }), (lines) => {
        let sum = new Money(0, 'USD');
        for (const line of lines) sum = sum.add(line);
        expect(documentTotals('USD', lines).equals(sum)).toBe(true);
      }),
    );
  });

  it('serialization round-trips: toString → constructor → toString', () => {
    fc.assert(
      fc.property(arbMoney('KWD'), (m) => {
        const reparsed = new Money(m.toString(), m.currency);
        expect(reparsed.equals(m)).toBe(true);
        expect(reparsed.toString()).toBe(m.toString());
      }),
    );
  });

  it('toBase(n secondary, R) and convertSettle(n × R base, 1, R) are the exact model pair', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (n, rate) => {
          // 02-conventions: fxRate R = base units per secondary unit.
          const baseAmount = toBase(
            new Money(String(n), 'USD'),
            String(rate),
            'KWD',
          );
          // exact scaling (numeric equality, string-independent)
          expect(baseAmount.equals(new Money(String(n * rate), 'KWD'))).toBe(true);
          // The reference example generalizes: what was handed over in BASE
          // settles exactly n secondary again.
          const settle = convertSettle(baseAmount, '1', 'USD', String(rate));
          expect(settle.equals(new Money(String(n), 'USD'))).toBe(true);
        },
      ),
    );
  });

  it('non-positive fx rates are rejected in both conversion functions', () => {
    const nonPositive = fc.integer({ max: 0 }).map((n) => String(n));
    fc.assert(
      fc.property(nonPositive, (rate) => {
        expect(() =>
          toBase(new Money('1', 'USD'), rate, 'KWD'),
        ).toThrow(/fxRate must be > 0/);
        expect(() =>
          convertSettle(new Money('1', 'KWD'), '1', 'USD', rate),
        ).toThrow(/settleFxRate must be > 0/);
        expect(() =>
          convertSettle(new Money('1', 'KWD'), rate, 'USD', '1'),
        ).toThrow(/tenderFxRate must be > 0/);
      }),
    );
  });

  it('configuration defines the whole universe (no third currency exists)', () => {
    fc.assert(
      fc.property(arbMoney('KWD'), arbMoney('USD'), (kwd, usd) => {
        expect(currencyOf(kwd.currency).decimals).toBe(3);
        expect(currencyOf(usd.currency).decimals).toBe(2);
        expect(() => currencyOf('GBP')).toThrow(/unknown currency "GBP"/);
      }),
    );
  });
});
