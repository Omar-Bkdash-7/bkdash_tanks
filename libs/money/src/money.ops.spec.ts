import { describe, expect, it, beforeAll } from 'vitest';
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
 * The operations of 16-libs.md under a test currency configuration
 * (base KWD, exponent 3; secondary USD, exponent 2).
 */
const TEST_CONFIG = {
  base: { code: 'KWD', decimals: 3 },
  secondary: { code: 'USD', decimals: 2 },
};

describe('money operations', () => {
  let KWD: string;
  let USD: string;

  beforeAll(() => {
    configureMoney(TEST_CONFIG);
    KWD = currencyOf('KWD').code;
    USD = currencyOf('USD').code;
  });

  describe('lineTotal', () => {
    it('multiplies quantity × unit price at the price currency scale', () => {
      // 2.5 × 19.200 → 48.000, serialized fixed at 3 decimals
      const total = lineTotal(new Quantity('2.5'), new Money('19.2', KWD));
      expect(total.toString()).toBe('48.000');
      expect(total.currency).toBe(KWD);
    });

    it('rounds half-up per line (02-conventions rounding row)', () => {
      // 1.333 × 13.5375 = 18.0464875 → 18.05
      expect(
        lineTotal(new Quantity('1.333'), new Money('13.5375', USD)).toString(),
      ).toBe('18.05');
      // sub-half stays down: 1 × 0.0049 → 0.00
      expect(
        lineTotal(new Quantity('1'), new Money('0.0049', USD)).toString(),
      ).toBe('0.00');
      // half-of-cent goes up: 0.5 × 0.009 = 0.0045 → 0.01
      expect(
        lineTotal(new Quantity('0.5'), new Money('0.009', USD)).toString(),
      ).toBe('0.01');
    });
  });

  describe('documentTotals', () => {
    it('computes sum(lines) − discount + delivery + tax', () => {
      // 12.34 + 56.78 − 1.23 + 4.56 + 7.89 = 80.34
      expect(
        documentTotals(USD, [new Money('12.34', USD), new Money('56.78', USD)], '1.23', '4.56', '7.89').toString(),
      ).toBe('80.34');
    });

    it('allows empty lines and totals to 0', () => {
      expect(documentTotals(USD, []).toString()).toBe('0.00');
      expect(
        documentTotals(USD, [], '0', '0', '0').toString(),
      ).toBe('0.00');
      expect(documentTotals(KWD, []).currency).toBe(KWD);
    });

    it('accepts Money or raw decimals for the components (wrapped with currency)', () => {
      // 12.34 + 56.78 − 1.00 + 4.56 + 7.89 (tax 7.8945 wraps/rounds to 7.89) = 80.57
      expect(
        documentTotals(
          USD,
          [new Money('12.34', USD), new Money('56.78', USD)],
          '1.00',
          new Money('4.56', USD),
          '7.8945',
        ).toString(),
      ).toBe('80.57');
    });

    it('defaults discount, delivery and tax to 0', () => {
      expect(
        documentTotals(KWD, [new Money('100.999', KWD), new Money('1.001', KWD)]).toString(),
      ).toBe('102.000');
    });

    it('throws when a line or a component is in another currency', () => {
      expect(() =>
        documentTotals(KWD, [new Money('1', KWD), new Money('1', USD)]),
      ).toThrow(/mismatch — line is USD, document is KWD/);
      expect(() =>
        documentTotals(USD, [], new Money('1', KWD)),
      ).toThrow(/component is KWD, document is USD/);
    });

    it('throws for an unknown document currency', () => {
      expect(() => documentTotals('EUR', [])).toThrow(/unknown currency "EUR"/);
    });

    it('keeps PER-LINE rounding as the accumulation rule', () => {
      // Three half-cent lines: each rounds 0.005 → 0.01, total 0.03.
      // Rounding the (exact) sum instead would give round(0.015) = 0.02 —
      // per-line rounding is the rule of record (02-conventions).
      const halfCents = [
        new Money('0.005', USD),
        new Money('0.005', USD),
        new Money('0.005', USD),
      ];
      expect(documentTotals(USD, halfCents).toString()).toBe('0.03');
      expect(documentTotals(USD, halfCents).toString()).not.toBe('0.02');
    });
  });

  describe('toBase', () => {
    it('multiplies by the fxRate and rounds half-up onto the base scale', () => {
      // The 02-conventions invoice example: 1000 SECONDARY at fxRate 15000.
      const base = toBase(new Money('1000', USD), '15000', KWD);
      expect(base.currency).toBe(KWD);
      expect(base.toString()).toBe('15000000.000');
    });

    it('rounds to the base currency decimals, once', () => {
      // Inputs beyond the USD scale were already rounded at construction
      // (1000.23 stays a 2-dp value here). 1000.23 × 14999.9995 =
      // 15003449.499885 → HALF_UP at 3 dp → .500
      expect(
        toBase(new Money('1000.23', USD), '14999.9995', KWD).toString(),
      ).toBe('15003449.500');
    });

    it('is transparent when the currency already is the base (fxRate 1)', () => {
      expect(toBase(new Money('1000', KWD), 1, KWD).toString()).toBe('1000.000');
    });

    it('rejects a non-positive or unparseable fxRate', () => {
      expect(() => toBase(new Money('1', USD), '0', KWD)).toThrow(
        /fxRate must be > 0/,
      );
      expect(() => toBase(new Money('1', USD), '-2', KWD)).toThrow(
        /fxRate must be > 0/,
      );
      expect(() => toBase(new Money('1', USD), '15000,5', KWD)).toThrow(); // garbage
    });

    it('throws for an unknown base currency', () => {
      expect(() => toBase(new Money('1', USD), '1', 'EUR')).toThrow(
        /unknown currency "EUR"/,
      );
    });
  });

  describe('convertSettle', () => {
    it('solves the reference example: 7,500,000 base at fxRate 15,000 = 500 secondary', () => {
      const settle = convertSettle(
        new Money('7500000', KWD),
        '1', // tender IS base → tenderFxRate 1 (02-conventions.md)
        USD,
        '15000',
      );
      expect(settle.currency).toBe(USD);
      expect(settle.toString()).toBe('500.00');
      expect(settle.equals(new Money('500', USD))).toBe(true);
    });

    it('rounds the quotient once to the settle currency decimals', () => {
      // 10 / 3 = 3.333… (34 significant digits carried) → 3.33 HALF_UP
      expect(
        convertSettle(new Money('10', KWD), '1', USD, '3').toString(),
      ).toBe('3.33');
      // a tie at the settle scale rounds up: 1 / 8 = 0.125 → 0.13
      expect(convertSettle(new Money('1', KWD), '1', USD, '8').toString()).toBe(
        '0.13',
      );
    });

    it('applies both rates: tender currency ≠ base', () => {
      // Tender 100 USD (tenderFxRate 15000) = 1,500,000 KWD base;
      // /15 → 100,000 USD settle.
      const settle = convertSettle(
        new Money('100', USD),
        '15000',
        USD,
        '15',
      );
      expect(settle.toString()).toBe('100000.00');
    });

    it('rejects non-positive rates in either leg', () => {
      expect(() =>
        convertSettle(new Money('1', KWD), '0', USD, '15000'),
      ).toThrow(/tenderFxRate must be > 0/);
      expect(() =>
        convertSettle(new Money('1', KWD), '1', USD, '0'),
      ).toThrow(/settleFxRate must be > 0/);
    });

    it('throws for an unknown settle currency', () => {
      expect(() =>
        convertSettle(new Money('1', KWD), '1', 'EUR', '1'),
      ).toThrow(/unknown currency "EUR"/);
    });
  });
});
