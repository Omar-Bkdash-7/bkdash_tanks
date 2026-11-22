import { describe, expect, it } from 'vitest';
import { MemoryReportCache } from './report-cache.js';

/**
 * The cache is a leaky bucket on purpose: a value lives for its TTL and the
 * next read misses, which is how a report is rebuilt without a write path to
 * invalidate it (M5.9.1).
 */
describe('MemoryReportCache', () => {
  it('answers within its TTL and misses after it', async () => {
    const cache = new MemoryReportCache();
    await cache.set('reports:profit-loss:2026-11-01:2026-11-30', '{"ok":true}', 0.02);

    expect(
      await cache.get('reports:profit-loss:2026-11-01:2026-11-30'),
    ).toBe('{"ok":true}');

    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(
      await cache.get('reports:profit-loss:2026-11-01:2026-11-30'),
    ).toBeNull();
  });

  it('misses an entry that was never written', async () => {
    expect(await new MemoryReportCache().get('reports:cash-flow:x:y')).toBeNull();
  });
});
