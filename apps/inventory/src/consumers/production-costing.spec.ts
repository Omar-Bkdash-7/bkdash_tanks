import { describe, expect, it } from 'vitest';
import { distributeCost } from './production-costing.js';

/**
 * The split of M3.4 (07-production.md rule 1): the material cost plus the
 * extra cost is divided by `allocationWeight`, and each share by good
 * quantity. These cases pin the arithmetic the consumer depends on, including
 * the rounding remainder and the output that produced nothing.
 */
describe('production costing', () => {
  it('splits by weight and divides by good quantity', () => {
    const costed = distributeCost('1020', [
      { itemId: 'a', goodQty: '5', allocationWeight: '3' },
      { itemId: 'b', goodQty: '5', allocationWeight: '1' },
    ]);

    // 1020 x 3/4 = 765 -> 153 per unit; 1020 x 1/4 = 255 -> 51 per unit.
    expect(costed).toEqual([
      { itemId: 'a', goodQty: '5', valueBase: '765', unitCostBase: '153' },
      { itemId: 'b', goodQty: '5', valueBase: '255', unitCostBase: '51' },
    ]);
    const total = costed.reduce((sum, row) => sum + Number(row.valueBase), 0);
    expect(total).toBe(1020);
  });

  it('gives the rounding remainder to the largest share', () => {
    const costed = distributeCost('100', [
      { itemId: 'a', goodQty: '3', allocationWeight: '1' },
      { itemId: 'b', goodQty: '3', allocationWeight: '2' },
    ]);

    // 100 / 3 = 33.3333 and 66.6667 -> 100 exactly; with a cost that does not
    // divide, the total still has to leave the ledger.
    expect(
      costed.reduce((sum, row) => sum + Number(row.valueBase), 0),
    ).toBe(100);
    expect(costed[1].valueBase).toBe('66.6667');
  });

  it('keeps a share off an output that produced nothing', () => {
    const costed = distributeCost('90', [
      { itemId: 'a', goodQty: '0', allocationWeight: '2' },
      { itemId: 'b', goodQty: '3', allocationWeight: '1' },
    ]);

    // All 90 belong to the only output that has stock to carry them.
    expect(costed).toEqual([
      { itemId: 'b', goodQty: '3', valueBase: '90', unitCostBase: '30' },
    ]);
  });

  it('distributes nothing when the whole run was scrapped', () => {
    expect(
      distributeCost('90', [{ itemId: 'a', goodQty: '0', allocationWeight: '3' }]),
    ).toEqual([]);
  });
});
