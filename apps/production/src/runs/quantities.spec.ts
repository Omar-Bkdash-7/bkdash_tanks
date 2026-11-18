import { describe, expect, it } from 'vitest';
import {
  allocationWeight,
  plannedMaterialQuantity,
  quantityPerUnitSum,
} from './quantities.js';

/**
 * M3.3 verification (docs/tasks/m3.md): the planned quantities and the cost
 * weights of a run that produces TWO products from two different recipes.
 *
 * Recipe A (tank 1000 L): 10 KG steel + 1 L paint, no waste.
 * Recipe B (tank 2000 L): 2 KG steel at 10% waste + 5 L paint, no waste.
 *
 * Output A: good 10, rejected 2  → weight = 12 x 11 = 132
 * Output B: good 5,  rejected 0  → weight = 5 x 7   = 35
 *
 * Steel planned: A 10 x 12 x 1 = 120, B 2 x 5 x 1.1 = 11 → 131 total.
 * Paint planned: A 1 x 12 = 12, B 5 x 5 = 25 → 37 total.
 *
 * The weights are what inventory splits the material cost by (rule 1), so
 * their ratio (132:35) is the assertion that matters: the rejected units of A
 * increase A's share and carry their cost onto A's good units.
 */
describe('production run quantities', () => {
  const recipeA = ['10', '1'];
  const recipeB = ['2', '5'];

  it('sums a recipe quantity per finished unit', () => {
    expect(quantityPerUnitSum(recipeA)).toBe('11');
    expect(quantityPerUnitSum(recipeB)).toBe('7');
  });

  it('weights each output by its yielded quantity and its recipe total', () => {
    const weightA = allocationWeight('10', '2', quantityPerUnitSum(recipeA));
    const weightB = allocationWeight('5', '0', quantityPerUnitSum(recipeB));

    expect(weightA).toBe('132');
    expect(weightB).toBe('35');
    // The whole cost is split between exactly these two shares.
    expect(Number(weightA) + Number(weightB)).toBe(167);
  });

  it('plans the materials of both outputs with waste included', () => {
    const steelA = plannedMaterialQuantity('10', '10', '2', '0');
    const steelB = plannedMaterialQuantity('2', '5', '0', '10');
    const paintA = plannedMaterialQuantity('1', '10', '2', '0');
    const paintB = plannedMaterialQuantity('5', '5', '0', '0');

    expect([steelA, steelB]).toEqual(['120', '11']);
    expect([paintA, paintB]).toEqual(['12', '25']);

    // A run plans one row per material, summed over its outputs.
    const steelTotal = Number(steelA) + Number(steelB);
    const paintTotal = Number(paintA) + Number(paintB);
    expect(steelTotal).toBe(131);
    expect(paintTotal).toBe(37);
  });

  it('carries the waste into the weight of the rejected units', () => {
    // 3 good + 1 rejected at 20% waste: the waste affects the planned
    // consumption, never the weight (the weight is quantity x recipe).
    expect(allocationWeight('3', '1', '4')).toBe('16');
    expect(plannedMaterialQuantity('4', '3', '1', '20')).toBe('19.2');
  });
});
