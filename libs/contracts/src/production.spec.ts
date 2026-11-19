import { describe, expect, it } from 'vitest';
import { fuelCreateMessageSchema, runCreateMessageSchema } from './production.js';

const dates = [
  ['runCreate.plannedDate', runCreateMessageSchema.shape.plannedDate],
  ['runCreate.businessDate', runCreateMessageSchema.shape.businessDate],
  ['fuelCreate.businessDate', fuelCreateMessageSchema.shape.businessDate],
] as const;

/**
 * A run or a fuel entry is dated in the factory's calendar; a day that does
 * not exist has to fail at the contract rather than roll forward when the
 * service builds its Date.
 */
describe('production business dates', () => {
  it.each(dates)('%s refuses an impossible day', (_name, schema) => {
    expect(schema.safeParse('2026-02-31').success).toBe(false);
    expect(schema.safeParse('2025-02-29').success).toBe(false);
    expect(schema.safeParse('yesterday').success).toBe(false);
  });

  it.each(dates)('%s accepts a real day', (_name, schema) => {
    expect(schema.safeParse('2026-03-02').success).toBe(true);
    expect(schema.safeParse('2024-02-29').success).toBe(true);
  });
});
