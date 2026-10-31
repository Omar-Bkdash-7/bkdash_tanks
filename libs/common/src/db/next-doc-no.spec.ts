import { describe, expect, it, vi } from 'vitest';
import { formatDocNo, nextDocNo } from './next-doc-no.js';

/** Row shape as an alias so it satisfies `Record<string, unknown>`. */
type Row = {
  next_value: string | number | bigint;
};

/** Minimal SequencerClient double capturing SQL + params. */
function makeSequencer(values: Row[][] | null = null) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const queue = values;
  const tx = {
    $queryRawUnsafe: vi.fn(
      (sql: string, ...params: unknown[]): Promise<Row[]> => {
        calls.push({ sql, params });
        const next = queue?.shift() ?? [{ next_value: '1' }];
        return Promise.resolve(next);
      },
    ),
  };
  return { tx, calls };
}

describe('nextDocNo', () => {
  it('runs the raw upsert with parameters on the caller client', async () => {
    const { tx, calls } = makeSequencer([[{ next_value: '1' }]]);

    const value = await nextDocNo(tx, 'INV', 2026);

    expect(value).toBe(1);
    expect(calls[0].params).toEqual(['INV', 2026]);
    expect(calls[0].sql).toContain('INSERT INTO document_sequences');
    expect(calls[0].sql).toContain('ON CONFLICT (scope, period)');
    expect(calls[0].sql).toContain(
      'DO UPDATE SET next_value = document_sequences.next_value + 1',
    );
    expect(calls[0].sql).toContain('RETURNING next_value');
    // No string interpolation: parameters never end up embedded in the SQL.
    expect(calls[0].sql).not.toContain('INV');
    expect(calls[0].sql).not.toContain('2026');
  });

  it('normalizes string, number and bigint representations of next_value', async () => {
    for (const raw of [['7'], [7], [7n]] as const) {
      const { tx } = makeSequencer([[{ next_value: raw[0] }]]);
      expect(await nextDocNo(tx, 'INV', 2026)).toBe(7);
    }
  });

  it('throws when the upsert returns no row', async () => {
    const { tx } = makeSequencer([[]]);
    await expect(nextDocNo(tx, 'INV', 2026)).rejects.toThrow(/returned no row/);
  });

  it('throws when next_value exceeds the safe integer range', async () => {
    const { tx } = makeSequencer([[{ next_value: 2n ** 53n }]]);
    await expect(nextDocNo(tx, 'INV', 2026)).rejects.toThrow(/safe integer range/);
  });
});

describe('formatDocNo', () => {
  it('formats as SCOPE-YYYY-######', () => {
    expect(formatDocNo('INV', 2026, 1)).toBe('INV-2026-000001');
    expect(formatDocNo('SO', 2024, 20)).toBe('SO-2024-000020');
  });
});
