import { describe, expect, it } from 'vitest';
import { adjustmentCreateMessageSchema, businessDateSchema } from './inventory.js';

/**
 * Stock movements are dated in the factory's calendar: `2026-02-31` is not a
 * day, and a shape-only regex would have let the service store 3 March for it.
 */
describe('inventory business dates', () => {
  it('refuses a day that does not exist and accepts a real one', () => {
    expect(businessDateSchema.safeParse('2026-02-31').success).toBe(false);
    expect(businessDateSchema.safeParse('2026-04-31').success).toBe(false);
    expect(businessDateSchema.safeParse('2026-02-28').success).toBe(true);
    expect(businessDateSchema.safeParse('next monday').success).toBe(false);
  });

  it('knows leap years', () => {
    expect(businessDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(businessDateSchema.safeParse('2025-02-29').success).toBe(false);
  });

  it('applies the same rule to a movement message', () => {
    const result = adjustmentCreateMessageSchema.safeParse({
      actor: { userId: '0190f0aa-0000-7000-8000-0000000000ee' },
      businessDate: '2026-02-31',
      reason: 'count',
      lines: [],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(
      result.error.issues.some((issue) => issue.path[0] === 'businessDate'),
    ).toBe(true);
  });
});
