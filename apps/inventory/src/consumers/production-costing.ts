import { Decimal } from 'decimal.js';

/**
 * The costing arithmetic of a production run (docs/tasks/m3.md M3.4,
 * 07-production.md rule 1), kept pure so the split is testable without a
 * database or a message.
 *
 * The run's material cost (what the consumptions took out of stock at the
 * current average, plus `extraCostBase`) is split by `allocationWeight`, and
 * each share is divided by the output's GOOD quantity: that is the unit cost
 * the produced stock enters at.
 *
 * Two details the split must get right:
 *
 * - An output with `goodQty = 0` receives no stock, so it cannot carry cost:
 *   its share stays with the outputs that did produce something. If NO output
 *   produced anything, the cost stays where it already is — it left with the
 *   consumption (the whole run was scrapped), and inventing a home for it
 *   would put value on stock that does not exist.
 * - The shares are rounded to 4 decimals (valueBase) and the rounding
 *   remainder lands on the largest share, so the distributed total equals the
 *   total material cost exactly — the M3.4 verification item.
 */

const VALUE_DECIMALS = 4;
const COST_DECIMALS = 6;

export interface CostedOutput {
  itemId: string;
  goodQty: string;
  unitCostBase: string;
  valueBase: string;
}

export interface CostOutputInput {
  itemId: string;
  goodQty: string;
  allocationWeight: string;
}

export function distributeCost(
  totalCostBase: string,
  outputs: readonly CostOutputInput[],
): CostedOutput[] {
  const total = new Decimal(totalCostBase);
  const eligible = outputs.filter(
    (output) =>
      new Decimal(output.allocationWeight).gt(0) &&
      new Decimal(output.goodQty).gt(0),
  );
  if (eligible.length === 0) {
    return [];
  }

  const totalWeight = eligible.reduce(
    (sum, output) => sum.plus(output.allocationWeight),
    new Decimal(0),
  );
  const shares = eligible.map((output) => ({
    output,
    value: total
      .times(new Decimal(output.allocationWeight))
      .dividedBy(totalWeight)
      .toDecimalPlaces(VALUE_DECIMALS),
  }));

  const allocated = shares.reduce(
    (sum, share) => sum.plus(share.value),
    new Decimal(0),
  );
  const remainder = total.minus(allocated);
  if (!remainder.isZero()) {
    // The largest share absorbs the rounding: it distorts the split least.
    let largest = 0;
    for (const [index, share] of shares.entries()) {
      if (share.value.gt(shares[largest].value)) {
        largest = index;
      }
    }
    shares[largest].value = shares[largest].value.plus(remainder);
  }

  return shares.map((share) => ({
    itemId: share.output.itemId,
    goodQty: share.output.goodQty,
    valueBase: share.value.toString(),
    unitCostBase: share.value
      .dividedBy(share.output.goodQty)
      .toDecimalPlaces(COST_DECIMALS)
      .toString(),
  }));
}
