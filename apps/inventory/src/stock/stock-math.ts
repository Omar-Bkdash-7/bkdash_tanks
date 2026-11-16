import { decimalOf } from '@bkdash/money';
import { Decimal } from 'decimal.js';

/**
 * The weighted-average arithmetic of docs/design/05-inventory.md (M2.3),
 * isolated from SQL so it can be tested as pure functions.
 *
 * The three rules of the design, verbatim:
 *
 * 1. Inbound q at cost c: new average = (onHand x avg + q x c) / (onHand + q).
 *    If onHand <= 0 before the inbound, the new average is c.
 * 2. Outbound is priced at the current average and does not change it.
 * 3. Reversing an inbound movement is priced at its original cost and
 *    recomputes the average with the same formula. If the balance becomes <= 0
 *    the average stays unchanged.
 *
 * Rounding follows 02-conventions.md: quantities dec(18,3), unit costs and
 * averages dec(18,6), stock valuation dec(18,4), all ROUND_HALF_UP (the global
 * decimal.js configuration of `@bkdash/money`).
 */

export const QTY_PLACES = 3;
export const COST_PLACES = 6;
export const VALUE_PLACES = 4;

/** Largest quantity the dec(18,3) column can hold (15 integer digits). */
const MAX_QTY = decimalOf('1000000000000000');

/** The stored state of one `stock_balances` row. */
export interface BalanceState {
  onHand: Decimal;
  avgCost: Decimal;
}

export function roundQty(value: Decimal): Decimal {
  return value.toDecimalPlaces(QTY_PLACES);
}

export function roundCost(value: Decimal): Decimal {
  return value.toDecimalPlaces(COST_PLACES);
}

export function roundValue(value: Decimal): Decimal {
  return value.toDecimalPlaces(VALUE_PLACES);
}

/**
 * Parses a signed movement quantity: a non-zero decimal with at most three
 * fraction digits that fits dec(18,3). Never zero (the database's CHECK says
 * so too, but a caller deserves a typed error before SQL).
 */
export function parseQuantity(value: string): Decimal {
  const quantity = decimalOf(value);
  if (quantity.isZero()) {
    throw new Error('a movement quantity can never be zero');
  }
  if (quantity.decimalPlaces() > QTY_PLACES) {
    throw new Error(
      `a movement quantity has at most ${QTY_PLACES} fraction digits (got ${value})`,
    );
  }
  if (quantity.abs().gt(MAX_QTY)) {
    throw new Error(`a movement quantity exceeds dec(18,3) (got ${value})`);
  }
  return quantity;
}

/** Parses a unit cost: a positive decimal that fits dec(18,6). */
export function parseUnitCost(value: string): Decimal {
  const cost = decimalOf(value);
  if (cost.isNegative()) {
    throw new Error(`a unit cost can never be negative (got ${value})`);
  }
  if (cost.decimalPlaces() > COST_PLACES) {
    throw new Error(
      `a unit cost has at most ${COST_PLACES} fraction digits (got ${value})`,
    );
  }
  return cost;
}

/** `valueBase` of one movement: quantity x unit cost, rounded to dec(18,4). */
export function movementValue(
  quantity: Decimal,
  unitCost: Decimal,
): Decimal {
  return roundValue(quantity.mul(unitCost));
}

/**
 * Applies one movement to a balance state.
 *
 * `reversing` marks a movement that points at an original through
 * `reversalOfId`; it only changes the negative-quantity path (rule 3: the
 * average is recomputed at the original cost unless the balance ends at or
 * below zero).
 */
export function nextBalance(
  state: BalanceState,
  quantity: Decimal,
  unitCost: Decimal,
  reversing = false,
): BalanceState {
  const nextOnHand = roundQty(state.onHand.plus(quantity));

  if (quantity.isNegative()) {
    if (!reversing) {
      // Rule 2: outbound never moves the average.
      return { onHand: nextOnHand, avgCost: state.avgCost };
    }
    // Rule 3: a reversed inbound recomputes the average at the original cost,
    // unless the balance ends at or below zero.
    if (nextOnHand.lte(0)) {
      return { onHand: nextOnHand, avgCost: state.avgCost };
    }
    const avg = state.onHand
      .mul(state.avgCost)
      .plus(quantity.mul(unitCost))
      .div(nextOnHand);
    return { onHand: nextOnHand, avgCost: roundCost(avg) };
  }

  // Rule 1: inbound. A balance that is zero or negative has no average to
  // blend with — the inbound cost becomes the average.
  if (state.onHand.lte(0)) {
    return { onHand: nextOnHand, avgCost: roundCost(unitCost) };
  }
  const avg = state.onHand
    .mul(state.avgCost)
    .plus(quantity.mul(unitCost))
    .div(nextOnHand);
  return { onHand: nextOnHand, avgCost: roundCost(avg) };
}

/** The stored `value_base` of a balance: onHand x average, dec(18,4). */
export function balanceValue(state: BalanceState): Decimal {
  return roundValue(state.onHand.mul(state.avgCost));
}
