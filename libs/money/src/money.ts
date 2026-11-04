import './decimal-config.js';
import { Decimal } from 'decimal.js';
import { currencyOf } from './config.js';

/**
 * Money (docs/design/16-libs.md "money"):
 *
 * > `Money` (decimal.js Decimal and a currency) … Add and subtract throw on
 * > currency mismatch. Rounding is ROUND_HALF_UP to the currency's decimals.
 *
 * The invariant of the type: a `Money` value ALWAYS denotes an amount at its
 * currency's minor-unit scale. Both construction and every operation round
 * `ROUND_HALF_UP` to that scale, so the string serialization (`toString`,
 * value-preserving per "decimals serialize as strings") is stable and
 * operations such as `(a + b) - b` are exact. Inputs beyond the scale are
 * rounded up-front (02-conventions.md treats the currency exponent as part of
 * the value system, not an input detail).
 *
 * Currency codes are trimmed and upper-cased for comparison; a code the
 * configuration does not know ALWAYS throws — there is no hard-coded currency
 * list and no fallback.
 */

/** Anything a decimal can be built from: a parsed Decimal, a string, an int. */
export type Decimalish = Decimal | string | number;

/** Parses a {@link Decimalish}; garbage throws (never a NaN fallback). */
export function decimalOf(value: Decimalish): Decimal {
  return value instanceof Decimal ? value : new Decimal(value);
}

export class Money {
  /** The rounded amount at the currency's minor-unit scale. */
  readonly amount: Decimal;
  /** Canonical (upper-cased) currency code as configured. */
  readonly currency: string;
  /** The currency's minor-unit exponent (the transport/serialization scale). */
  readonly decimals: number;

  constructor(amount: Decimalish, currency: string) {
    const definition = currencyOf(currency);
    this.currency = definition.code;
    this.decimals = definition.decimals;
    this.amount = decimalOf(amount).toDecimalPlaces(
      definition.decimals,
      Decimal.ROUND_HALF_UP,
    );
  }

  /** Adds; a currency mismatch throws (16-libs.md). */
  add(other: Money): Money {
    this.assertSameCurrency(other, 'add');
    return new Money(this.amount.add(other.amount), this.currency);
  }

  /** Subtracts from `this`; a currency mismatch throws (16-libs.md). */
  subtract(other: Money): Money {
    this.assertSameCurrency(other, 'subtract');
    return new Money(this.amount.sub(other.amount), this.currency);
  }

  /** Same currency and exactly the same amount (at the currency scale). */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.amount.eq(other.amount);
  }

  /**
   * String serialization: the FIXED form at the currency scale (never
   * exponential notation, always parseable back, binary-data friendly for
   * NUMERIC columns and JSON payloads). "Decimals serialize as strings"
   * (16-libs.md).
   */
  toString(): string {
    return this.amount.toFixed(this.decimals);
  }

  private assertSameCurrency(other: Money, operation: string): void {
    if (this.currency !== other.currency) {
      throw new Error(
        `money: currency mismatch — cannot ${operation} ` +
          `${this.currency} and ${other.currency}`,
      );
    }
  }
}
