import './decimal-config.js';
import type { Decimal } from 'decimal.js';
import { decimalOf, type Decimalish } from './money.js';

/**
 * Quantity (docs/design/16-libs.md "money" — `Quantity` next to `Money`):
 *
 * A decimal without a currency: items, hours, units of a line. Unlike
 * `Money` it has no rounding identity — it keeps the decimal as given (a
 * quantity of 1.333 items is exact). Garbage input throws, so a quantity can
 * never be a NaN or an unparsed string ("x").
 */
export class Quantity {
  /** The exact decimal as given (no currency rounding). */
  readonly value: Decimal;

  constructor(value: Decimalish) {
    this.value = decimalOf(value);
  }

  /** String serialization (value-preserving). */
  toString(): string {
    return this.value.toString();
  }
}
