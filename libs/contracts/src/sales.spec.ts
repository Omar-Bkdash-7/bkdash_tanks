import { describe, expect, it } from 'vitest';
import {
  customerDeletionCheckMessageSchema,
  customerDeletionCheckResponseSchema,
  parseOrderCreateMessage,
} from './sales.js';

const valid = {
  actor: { userId: '0190f0aa-0000-7000-8000-0000000000ee' },
  source: 'STAFF',
  customerId: '0190f0aa-0000-7000-8000-0000000c0001',
  currency: 'USD',
  fxRate: '15000',
  orderDate: '2026-03-02',
  deliveryMethod: 'PICKUP',
  lines: [
    { itemId: '0190f0aa-0000-7000-8000-0000000a0001', quantity: '2' },
  ],
};

describe('parseOrderCreateMessage business dates', () => {
  it('accepts a real calendar day', () => {
    expect(
      parseOrderCreateMessage({
        ...valid,
        requestedDeliveryDate: '2026-03-05',
      }).requestedDeliveryDate,
    ).toBe('2026-03-05');
  });

  it('refuses a day that does not exist instead of rolling it forward', () => {
    // `new Date('2026-02-31T00:00:00Z')` is 3 March: a shape-only regex would
    // have stored an order under a day nobody picked.
    expect(() =>
      parseOrderCreateMessage({ ...valid, orderDate: '2026-02-31' }),
    ).toThrow(/orderDate/);
    expect(() =>
      parseOrderCreateMessage({
        ...valid,
        requestedDeliveryDate: '2026-04-31',
      }),
    ).toThrow(/requestedDeliveryDate/);
  });

  it('knows leap years', () => {
    expect(
      parseOrderCreateMessage({ ...valid, orderDate: '2024-02-29' }).orderDate,
    ).toBe('2024-02-29');
    expect(() =>
      parseOrderCreateMessage({ ...valid, orderDate: '2025-02-29' }),
    ).toThrow(/orderDate/);
  });

  it('still refuses a free-form string', () => {
    expect(() =>
      parseOrderCreateMessage({ ...valid, orderDate: 'next monday' }),
    ).toThrow(/orderDate/);
  });
});

describe('customer deletion check (P0.8)', () => {
  const userId = '0190f0aa-0000-7000-8000-0000000000ee';

  it('is scoped by userId alone', () => {
    expect(customerDeletionCheckMessageSchema.parse({ userId })).toEqual({
      userId,
    });
    expect(
      customerDeletionCheckMessageSchema.safeParse({ userId, customerId: userId }).success,
    ).toBe(false);
  });

  it('allows a user with no customer and names the linked one otherwise', () => {
    expect(customerDeletionCheckResponseSchema.parse({ ok: true, customerId: null })).toEqual({
      ok: true,
      customerId: null,
    });
    expect(customerDeletionCheckResponseSchema.parse({ ok: true, customerId: userId })).toEqual({
      ok: true,
      customerId: userId,
    });
  });

  it('carries the blocker and its evidence', () => {
    expect(
      customerDeletionCheckResponseSchema.parse({
        ok: false,
        reason: 'balance_not_zero',
        balances: [{ currency: 'USD', amount: '12.50' }],
        openOrders: 0,
      }),
    ).toMatchObject({ reason: 'balance_not_zero' });
    expect(
      customerDeletionCheckResponseSchema.parse({
        ok: false,
        reason: 'open_orders',
        balances: [],
        openOrders: 2,
      }),
    ).toMatchObject({ reason: 'open_orders' });
    expect(
      customerDeletionCheckResponseSchema.safeParse({
        ok: false,
        reason: 'deleted',
        balances: [],
        openOrders: 0,
      }).success,
    ).toBe(false);
  });
});
