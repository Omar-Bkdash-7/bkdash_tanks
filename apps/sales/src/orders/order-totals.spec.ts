import { configureMoney } from '@bkdash/money';
import { describe, expect, it } from 'vitest';
import { computeOrderTotals } from './order-totals.js';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

describe('computeOrderTotals', () => {
  it('rounds each line half-up to the document currency and sums the rounded lines', () => {
    const totals = computeOrderTotals({
      currency: 'USD',
      lines: [
        { quantity: '3', unitPrice: '10.005' }, // 30.015 → 30.02
        { quantity: '1', unitPrice: '0.005' }, // 0.005 → 0.01
      ],
    });
    expect(totals).not.toBeNull();
    expect(totals?.lineTotals).toEqual(['30.02', '0.01']);
    expect(totals?.subtotal).toBe('30.03');
    expect(totals?.total).toBe('30.03');
  });

  it('subtracts the line discount before rounding up, and applies the document extras', () => {
    const totals = computeOrderTotals({
      currency: 'USD',
      lines: [
        { quantity: '2', unitPrice: '19.99', discountAmount: '0.99' }, // 39.98 − 0.99
        { quantity: '1', unitPrice: '5' },
      ],
      discountAmount: '2',
      deliveryFee: '7.5',
      taxAmount: '1.25',
    });
    expect(totals?.lineTotals).toEqual(['38.99', '5.00']);
    expect(totals?.subtotal).toBe('43.99');
    expect(totals?.total).toBe('50.74'); // 43.99 − 2 + 7.5 + 1.25
  });

  it('rounds a whole-unit currency to its zero decimals', () => {
    const totals = computeOrderTotals({
      currency: 'SYP',
      lines: [{ quantity: '2', unitPrice: '1500.5' }], // 3001
    });
    expect(totals?.lineTotals).toEqual(['3001']);
    expect(totals?.total).toBe('3001');
  });

  it('refuses a line discount larger than its line', () => {
    expect(
      computeOrderTotals({
        currency: 'USD',
        lines: [{ quantity: '1', unitPrice: '5', discountAmount: '5.01' }],
      }),
    ).toBeNull();
  });

  it('refuses a document discount larger than the order', () => {
    expect(
      computeOrderTotals({
        currency: 'USD',
        lines: [{ quantity: '1', unitPrice: '5' }],
        discountAmount: '6',
      }),
    ).toBeNull();
  });
});
