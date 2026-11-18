import { resolvePrice, type PriceTier } from './price-resolution.js';

const ITEM = '0190f0aa-0000-7000-8000-0000000000c1';
const OTHER_ITEM = '0190f0aa-0000-7000-8000-0000000000c2';

/** USD: 1+ at 12.50, 10+ at 11.00, 50+ at 9.75. */
const TIERS: PriceTier[] = [
  { itemId: ITEM, currency: 'USD', minQty: '1', unitPrice: '12.5' },
  { itemId: ITEM, currency: 'USD', minQty: '10', unitPrice: '11' },
  { itemId: ITEM, currency: 'USD', minQty: '50', unitPrice: '9.75' },
  // The same item priced in the base currency: a second, independent ladder.
  { itemId: ITEM, currency: 'SYP', minQty: '1', unitPrice: '9000' },
  { itemId: ITEM, currency: 'SYP', minQty: '100', unitPrice: '8500.5' },
];

describe('resolvePrice (docs/design/08-sales.md)', () => {
  it('picks the highest tier at or below the quantity', () => {
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '1' })).toEqual({
      minQty: '1',
      unitPrice: '12.5',
    });
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '9.999' })).toEqual({
      minQty: '1',
      unitPrice: '12.5',
    });
    // A tier boundary is inclusive: exactly 10 already earns the 10+ price.
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '10' })).toEqual({
      minQty: '10',
      unitPrice: '11',
    });
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '49.5' })).toEqual({
      minQty: '10',
      unitPrice: '11',
    });
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '50' })).toEqual({
      minQty: '50',
      unitPrice: '9.75',
    });
    // Above the last tier the last tier keeps applying.
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'USD', quantity: '100000' })).toEqual({
      minQty: '50',
      unitPrice: '9.75',
    });
  });

  it('keeps one ladder per currency and never converts', () => {
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'SYP', quantity: '5' })?.unitPrice).toBe(
      '9000',
    );
    // 50 reaches the USD 50+ tier but is still below the SYP 100+ tier.
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'SYP', quantity: '50' })?.unitPrice).toBe(
      '9000',
    );
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'SYP', quantity: '100' })?.unitPrice).toBe(
      '8500.5',
    );
  });

  it('answers null when the currency has no price for the item', () => {
    expect(resolvePrice(TIERS, { itemId: ITEM, currency: 'EUR', quantity: '1' })).toBeNull();
    expect(resolvePrice(TIERS, { itemId: OTHER_ITEM, currency: 'USD', quantity: '1' })).toBeNull();
    expect(resolvePrice([], { itemId: ITEM, currency: 'USD', quantity: '1' })).toBeNull();
  });

  it('treats a quantity below the first tier as unpriced', () => {
    const tiers: PriceTier[] = [
      { itemId: ITEM, currency: 'USD', minQty: '5', unitPrice: '10' },
    ];
    expect(resolvePrice(tiers, { itemId: ITEM, currency: 'USD', quantity: '4.999' })).toBeNull();
    expect(resolvePrice(tiers, { itemId: ITEM, currency: 'USD', quantity: '5' })).not.toBeNull();
  });
});
