import { Decimal } from 'decimal.js';

/**
 * The quantity arithmetic of docs/design/07-production.md (M3.3), kept as
 * pure functions so the rules are testable without a database or a service.
 *
 * - `plannedQty` of a material = SUM over the run's outputs of
 *   `quantityPerUnit x (goodQty + rejectQty) x (1 + wastePercent / 100)`.
 *   The waste is expected loss, so it is planned into the consumption: the
 *   run is allowed (and expected) to take more than the recipe strictly says.
 * - `allocationWeight` of an output = `(goodQty + rejectQty) x the sum of the
 *   recipe's quantities per unit` (rule 1). The rejected units carry the same
 *   weight as the good ones, which is how their cost ends up on the good
 *   units: the rejected ones receive no stock (M3.4), so their share of the
 *   cost stays with what was produced.
 *
 * Quantities are dec(18,3) and weights dec(18,3); both are rounded once, at
 * the end, so an aggregate never accumulates rounding noise. Values travel as
 * decimal strings (02-conventions.md): JSON numbers are doubles.
 */

const QUANTITY_DECIMALS = 3;

function decimal(value: string): Decimal {
  const parsed = new Decimal(value);
  if (!parsed.isFinite()) {
    throw new Error(`not a finite decimal: "${value}"`);
  }
  return parsed;
}

/** `goodQty + rejectQty` — what the output actually yielded. */
export function outputQuantity(goodQty: string, rejectQty: string): Decimal {
  return decimal(goodQty).plus(decimal(rejectQty));
}

/** The weight an output's cost share is computed from (rule 1). */
export function allocationWeight(
  goodQty: string,
  rejectQty: string,
  quantityPerUnitSum: string,
): string {
  return outputQuantity(goodQty, rejectQty)
    .times(decimal(quantityPerUnitSum))
    .toDecimalPlaces(QUANTITY_DECIMALS)
    .toString();
}

/** The recipe's quantities per unit summed over all its lines. */
export function quantityPerUnitSum(lineQuantities: readonly string[]): string {
  return lineQuantities
    .reduce((total, quantity) => total.plus(decimal(quantity)), new Decimal(0))
    .toString();
}

/**
 * The planned consumption of one material by one output, waste included.
 * `wastePercent` is a percentage (2 = 2%), matching `bom_lines.waste_percent`
 * and the operator's screen.
 */
export function plannedMaterialQuantity(
  quantityPerUnit: string,
  goodQty: string,
  rejectQty: string,
  wastePercent: string,
): string {
  const withWaste = new Decimal(1).plus(decimal(wastePercent).dividedBy(100));
  return decimal(quantityPerUnit)
    .times(outputQuantity(goodQty, rejectQty))
    .times(withWaste)
    .toDecimalPlaces(QUANTITY_DECIMALS)
    .toString();
}
