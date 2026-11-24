import { describe, expect, it, beforeAll } from 'vitest';
import { Decimal } from 'decimal.js';
import {
  Money,
  Quantity,
  configureMoney,
  currencyOf,
  getMoneyConfiguration,
} from './index.js';

/**
 * The test currency configuration (the M0.9.1 verify step): base KWD with
 * the ISO 4217 minor-unit exponent of 3, secondary USD with exponent 2.
 * Both exponents come from the CONFIGURATION — nothing derives them.
 */
const TEST_CONFIG = {
  base: { code: 'kwd', decimals: 3 }, // lowercase input on purpose
  secondary: { code: 'USD', decimals: 2 },
};

/**
 * Before any configuration the whole universe of Money must be unusable —
 * there is no hard-coded currency list and no fallback (16-libs.md). This
 * describe runs FIRST in the file: vitest isolates module state per file and
 * executes describes in declaration order.
 */
describe('before configureMoney', () => {
  it('currencyOf throws with the missing-configuration error', () => {
    expect(() => currencyOf('KWD')).toThrow(
      /currency configuration missing.*configureMoney/s,
    );
  });

  it('Money construction throws the same way', () => {
    expect(() => new Money('1', 'KWD')).toThrow(
      /currency configuration missing/,
    );
  });

  it('getMoneyConfiguration refuses to hand out a default', () => {
    expect(() => getMoneyConfiguration()).toThrow(
      /there is no hard-coded currency list|missing/s,
    );
  });
});

describe('currency configuration', () => {
  let config: ReturnType<typeof configureMoney>;

  beforeAll(() => {
    config = configureMoney(TEST_CONFIG);
  });

  it('normalizes codes and exposes both currencies', () => {
    expect(config.baseCurrency).toBe('KWD'); // 'kwd' input, no fallback
    expect(config.secondaryCurrency).toBe('USD');
    expect(config.decimalsOf('KWD')).toBe(3);
    expect(config.decimalsOf('usd')).toBe(2); // lookup normalizes too
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('currencyOf returns the canonical definition', () => {
    expect(currencyOf('kwd')).toEqual({ code: 'KWD', decimals: 3 });
    expect(currencyOf('USD')).toEqual({ code: 'USD', decimals: 2 });
  });

  it('an unknown currency throws with the configured universe', () => {
    expect(() => currencyOf('EUR')).toThrow(
      /unknown currency "EUR".*KWD \(3 decimals\), USD \(2 decimals\)/s,
    );
  });

  it('rejects malformed currency configuration', () => {
    expect(() =>
      configureMoney({
        base: { code: 'EURO', decimals: 2 },
        secondary: { code: 'USD', decimals: 2 },
      }),
    ).toThrow(/3-letter ISO 4217 code.*EURO/s);
    expect(() =>
      configureMoney({
        base: { code: 'KWD', decimals: 5 },
        secondary: { code: 'USD', decimals: 2 },
      }),
    ).toThrow(/integer 0\.\.4/);
    expect(() =>
      configureMoney({
        base: { code: 'KWD', decimals: 1.5 },
        secondary: { code: 'USD', decimals: 2 },
      }),
    ).toThrow(/integer 0\.\.4/);
  });

  it('rejects a degenerate pair of one currency', () => {
    expect(() =>
      configureMoney({
        base: { code: 'USD', decimals: 2 },
        secondary: { code: ' usd ', decimals: 2 }, // normalization applies
      }),
    ).toThrow(/base and secondary currency must differ.*USD/s);
    expect(getMoneyConfiguration().baseCurrency).toBe('KWD'); // left intact
  });

  it('reconfiguration overwrites (last configuration wins)', () => {
    const swap = configureMoney({
      base: { code: 'JPY', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    expect(swap.baseCurrency).toBe('JPY');
    expect(() => getMoneyConfiguration().decimalsOf('KWD')).toThrow(
      /unknown currency "KWD"/,
    );
    expect(getMoneyConfiguration().decimalsOf('JPY')).toBe(0);

    // Restore for the later describes in this file.
    configureMoney(TEST_CONFIG);
    expect(getMoneyConfiguration().baseCurrency).toBe('KWD');
  });
});

describe('Money', () => {
  let KWD: string;
  let USD: string;

  beforeAll(() => {
    KWD = currencyOf('KWD').code;
    USD = currencyOf('USD').code;
  });

  it('rounds ROUND_HALF_UP to each currency exponent at construction', () => {
    expect(new Money('12.345', USD).toString()).toBe('12.35');
    expect(new Money('12.344', USD).toString()).toBe('12.34');
    expect(new Money('12.345', KWD).toString()).toBe('12.345'); // 3 decimals
    expect(new Money('0.0005', KWD).toString()).toBe('0.001'); // ties up
    expect(new Money('-0.0005', KWD).toString()).toBe('-0.001'); // away from 0
    expect(new Money('2.5', USD).amount.toFixed(2)).toBe('2.50');
  });

  it('normalizes the currency reference and never accepts unknown codes', () => {
    expect(new Money('10', ' usd ').currency).toBe('USD');
    expect(() => new Money('1', 'EUR')).toThrow(/unknown currency "EUR"/);
  });

  it('adds and subtracts at the currency scale', () => {
    const a = new Money('12.345', KWD);
    const b = new Money('0.555', KWD);
    expect(a.add(b).toString()).toBe('12.900');
    // Construction rounds operands beyond the scale first: 1.345 → 1.35,
    // 2.655 → 2.66 (HALF_UP), so the sum is 4.01 at the USD scale.
    expect(new Money('1.345', USD).add(new Money('2.655', USD)).toString()).toBe('4.01');
    expect(new Money('5', KWD).subtract(new Money('2.5', KWD)).toString()).toBe('2.500');
    // exact: (a - b) + b === a at the scale
    expect(new Money('99.999', KWD).subtract(a).add(a).toString()).toBe('99.999');
  });

  it('throws on currency mismatch for add and subtract', () => {
    const kwd = new Money('1', KWD);
    const usd = new Money('1', USD);
    expect(() => kwd.add(usd)).toThrow(
      /mismatch — cannot add KWD and USD/,
    );
    expect(() => kwd.subtract(usd)).toThrow(
      /mismatch — cannot subtract KWD and USD/,
    );
    expect(() => usd.add(kwd)).toThrow(
      /mismatch — cannot add USD and KWD/,
    );
  });

  it('equals compares value and currency', () => {
    expect(new Money('500', 'KWD').equals(new Money('500', KWD))).toBe(true);
    expect(new Money('500', KWD).equals(new Money('501', KWD))).toBe(false);
    expect(new Money('500', KWD).equals(new Money('500', USD))).toBe(false);
  });

  it('serializes as a fixed, value-preserving string and re-parses from it', () => {
    const m = new Money('12.345678', KWD);
    expect(m.toString()).toBe('12.346'); // fixed at the currency scale
    expect(new Money('1000', KWD).toString()).toBe('1000.000'); // padded to scale
    expect(new Money(m.toString(), m.currency).toString()).toBe(m.toString());
  });

  it('handles numbers far beyond binary64-exact without drift', () => {
    // 9e24, 25 digits — a binary64 double would lose digits at this magnitude.
    const large = '9' + '0'.repeat(24);
    const sum = new Money(large, KWD).add(new Money('999', KWD));
    // The result is exact AND non-exponential in serialization.
    const expectedOperand = '9' + '0'.repeat(21) + '999'; // 9e24 + 999
    expect(sum.equals(new Money(expectedOperand, KWD))).toBe(true);
    expect(sum.toString()).toBe(`${expectedOperand}.000`);
    const precise = '1234567890123456789.123';
    expect(
      new Money(precise, KWD).subtract(new Money(precise, KWD)).toString(),
    ).toBe('0.000');
  });

  it('keeps Decimal arithmetic accessible (readonly amount)', () => {
    const m = new Money('500.50', KWD);
    expect((m.amount as Decimal).toFixed(3)).toBe('500.500');
  });
});

describe('Quantity', () => {
  it('keeps the exact decimal as given (no rounding)', () => {
    const q = new Quantity('1.333');
    expect(q.value.toString()).toBe('1.333');
    expect(new Quantity(2).value.toString()).toBe('2');
    expect(new Quantity(new Decimal('0.00007')).toString()).toBe('0.00007');
  });

  it('throws on garbage input instead of producing a NaN-like value', () => {
    expect(() => new Quantity('abc')).toThrow();
    expect(() => new Quantity('')).toThrow();
    expect(Number.isNaN(new Quantity('1.5').value.toNumber())).toBe(false);
  });
});

describe('CI probe', () => {
  it('fails on purpose so the required unit check goes red', () => {
    expect(1).toBe(2);
  });
});
