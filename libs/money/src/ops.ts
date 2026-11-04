import './decimal-config.js';
import { Decimal } from 'decimal.js';
import { currencyOf } from './config.js';
import { Money, decimalOf, type Decimalish } from './money.js';
import type { Quantity } from './quantity.js';

/**
 * The money operations of docs/design/16-libs.md and the two-currency model
 * of docs/design/02-conventions.md:
 *
 * - `lineTotal(quantity, unitPrice)` — quantity × unit price, rounded to the
 *   price currency's decimals (02-conventions.md: "Each line is rounded
 *   half-up to its currency decimals").
 * - `documentTotals(currency, lines, discount, delivery, tax)` — document
 *   total, empty lines allowed: the sum of ALREADY-ROUNDED line totals −
 *   discount + delivery fee + tax (02-conventions.md rounding row). Per-line
 *   rounding is the rule of record: the total is NOT re-rounded from the
 *   unrounded line sum.
 * - `toBase(amount, fxRate, baseCurrency)` — base = amount × fxRate,
 *   rounded to the base currency's decimals
 *   (e.g. the 02-conventions.md invoice: toBase(1000 SECONDARY, 15000) is
 *   15,000,000 BASE).
 * - `convertSettle(tender, tenderFxRate, settleCurrency, settleFxRate)` —
 *   base = tender × tenderFxRate (full precision: the doc specifies rounding
 *   for `toBase` only), settle = base / settleFxRate, rounded once to the
 *   settle currency's decimals.
 *
 * `fxRate` is always "BASE units per one unit of the document currency and
 * is 1 when the currency is BASE"; every rate must be positive (the
 * `fxRate > 0` invariant of 02-conventions.md).
 */

/** A Money OF the document currency, or a raw decimal wrapped with it. */
function intoDocumentCurrency(value: Decimalish | Money, currency: string): Money {
  if (value instanceof Money) {
    if (value.currency !== currency) {
      throw new Error(
        `money: currency mismatch — document totals component is ` +
          `${value.currency}, document is ${currency}`,
      );
    }
    return value; // already at the currency scale (Money invariant)
  }
  return new Money(value, currency);
}

/** The line total: quantity × unit price at the price currency's scale. */
export function lineTotal(quantity: Quantity, unitPrice: Money): Money {
  return new Money(quantity.value.times(unitPrice.amount), unitPrice.currency);
}

/**
 * Document total = sum of lines − discount + delivery fee + tax, in the
 * document currency (empty lines allowed — an empty draft totals to 0).
 *
 * `discount`/`deliveryFee`/`tax` accept a `Money` of the document currency
 * or a raw decimal (string/integer/Decimal) which is wrapped with
 * `currency` — the explicit currency parameter is what makes raw payload
 * strings safe. Any currency mismatch (a line or a component in a different
 * currency) throws.
 */
export function documentTotals(
  currency: string,
  lines: readonly Money[],
  discount: Decimalish | Money = 0,
  deliveryFee: Decimalish | Money = 0,
  tax: Decimalish | Money = 0,
): Money {
  const documentCurrency = currencyOf(currency).code;
  let sum = new Money(0, documentCurrency);
  for (const line of lines) {
    if (line.currency !== documentCurrency) {
      throw new Error(
        `money: currency mismatch — line is ${line.currency}, ` +
          `document is ${documentCurrency}`,
      );
    }
    sum = sum.add(line);
  }
  return sum
    .subtract(intoDocumentCurrency(discount, documentCurrency))
    .add(intoDocumentCurrency(deliveryFee, documentCurrency))
    .add(intoDocumentCurrency(tax, documentCurrency));
}

/**
 * The BASE amount of `amount`: base = amount × fxRate, rounded to the base
 * currency's decimals. Rounding happens once, ROUND_HALF_UP at the base
 * scale (16-libs.md: "rounded to base decimals").
 */
export function toBase(
  amount: Money,
  fxRate: Decimalish,
  baseCurrency: string,
): Money {
  const base = currencyOf(baseCurrency);
  const rate = assertPositiveRate(fxRate, 'fxRate');
  return new Money(amount.amount.times(rate), base.code);
}

/**
 * The SETTLE amount of a payment (02-conventions.md §3): what was handed
 * over (`tender`, with its own fxRate to base) becomes
 * `base = tender × tenderFxRate` at full precision, and
 * `settle = base / settleFxRate` is returned as Money of `settleCurrency`,
 * rounded once to the settle currency's decimals. The reference example:
 * tender 7,500,000 BASE (tenderFxRate 1) at settleFxRate 15,000 settles
 * exactly 500 SECONDARY.
 */
export function convertSettle(
  tender: Money,
  tenderFxRate: Decimalish,
  settleCurrency: string,
  settleFxRate: Decimalish,
): Money {
  const settle = currencyOf(settleCurrency);
  const tenderRate = assertPositiveRate(tenderFxRate, 'tenderFxRate');
  const settleRate = assertPositiveRate(settleFxRate, 'settleFxRate');
  const base = tender.amount.times(tenderRate);
  return new Money(base.dividedBy(settleRate), settle.code);
}

function assertPositiveRate(rate: Decimalish, label: string): Decimal {
  const value = decimalOf(rate);
  if (!value.gt(0)) {
    throw new Error(`money: ${label} must be > 0 (${value.toString()})`);
  }
  return value;
}
