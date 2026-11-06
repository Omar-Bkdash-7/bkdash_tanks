import { describe, expect, it, vi } from 'vitest';
import {
  claim,
  complete,
  discard,
  purgeExpired,
  readLive,
} from './store.js';

/**
 * Scripted raw-SQL double: calls are recorded and each call consumes the
 * next scripted result (FIFO). The audits below pin the exact SQL shapes
 * (the contract the real Postgres satisfies) and the bound parameters.
 */
function makeStore(scripted: {
  queries?: Array<Array<Record<string, unknown>>>;
  executes?: number[];
}) {
  const calls: { op: 'query' | 'execute'; query: string; values: unknown[] }[] =
    [];
  const queryQueue = [...(scripted.queries ?? [])];
  const executeQueue = [...(scripted.executes ?? [])];
  const store = {
    $queryRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      calls.push({ op: 'query', query, values });
      return queryQueue.shift() ?? [];
    }),
    $executeRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      calls.push({ op: 'execute', query, values });
      return executeQueue.shift() ?? 0;
    }),
  };
  return { store, calls };
}

describe('claim (insert-first)', () => {
  it('inserts the IN_PROGRESS row first with an expired-takeover ON CONFLICT', async () => {
    const { store, calls } = makeStore({ executes: [1] });
    const expiresAt = new Date('2026-11-06T00:00:00.000Z');

    const owned = await claim(store, {
      scope: 'user-1:/things',
      key: 'k-1',
      requestHash: 'a'.repeat(64),
      expiresAt,
    });

    expect(owned).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('execute');
    const sql = calls[0].query;
    expect(sql).toContain('INSERT INTO idempotency_keys');
    // insert-first columns of the shared table (03-common-tables.md)
    expect(sql).toContain('("scope", "key", "request_hash", "expires_at")');
    // a unique violation maps to the existing record…
    expect(sql).toContain('ON CONFLICT ("scope", "key") DO UPDATE');
    // …and expired keys count as absent (atomic take-over):
    expect(sql).toContain("WHERE idempotency_keys.expires_at <= now()");
    // the take-over resets the claim in place
    expect(sql).toContain("status = 'IN_PROGRESS'");
    expect(calls[0].values).toEqual([
      'user-1:/things',
      'k-1',
      'a'.repeat(64),
      '2026-11-06T00:00:00.000Z',
    ]);
  });

  it('returns false when a live row already holds the key', async () => {
    const { store } = makeStore({ executes: [0] });
    const owned = await claim(store, {
      scope: 's',
      key: 'k',
      requestHash: 'b'.repeat(64),
      expiresAt: new Date('2026-11-06T00:00:00.000Z'),
    });
    expect(owned).toBe(false);
  });
});

describe('readLive', () => {
  it('selects only non-expired rows and maps the snake_case columns', async () => {
    const row = {
      scope: 'user-1:/things',
      key: 'k-1',
      request_hash: 'c'.repeat(64),
      status: 'COMPLETED',
      response_code: 201,
      response_body: { ok: true },
      created_at: '2026-11-04T10:00:00.000Z',
      expires_at: '2026-11-05T10:00:00.000Z',
    };
    const { store, calls } = makeStore({ queries: [[row]] });

    const record = await readLive(store, 'user-1:/things', 'k-1');

    expect(record).toMatchObject({
      scope: 'user-1:/things',
      key: 'k-1',
      requestHash: 'c'.repeat(64),
      status: 'COMPLETED',
      responseCode: 201,
      responseBody: { ok: true },
    });
    expect(record?.createdAt.toISOString()).toBe('2026-11-04T10:00:00.000Z');
    expect(calls[0].op).toBe('query');
    // expired keys are invisible for the caller — expiry is a live filter
    expect(calls[0].query).toContain('expires_at > now()');
    expect(calls[0].query).toContain('WHERE "scope" = $1 AND "key" = $2');
    expect(calls[0].values).toEqual(['user-1:/things', 'k-1']);
  });

  it('maps an in-progress row with no response yet', async () => {
    const row = {
      scope: 's',
      key: 'k',
      request_hash: 'd'.repeat(64),
      status: 'IN_PROGRESS',
      response_code: null,
      response_body: null,
      created_at: '2026-11-04T10:00:00.000Z',
      expires_at: '2026-11-05T10:00:00.000Z',
    };
    const { store } = makeStore({ queries: [[row]] });
    const record = await readLive(store, 's', 'k');
    expect(record?.status).toBe('IN_PROGRESS');
    expect(record?.responseCode).toBeNull();
    expect(record?.responseBody).toBeNull();
  });

  it('returns null when nothing live exists', async () => {
    const { store } = makeStore({ queries: [[]] });
    expect(await readLive(store, 's', 'k')).toBeNull();
  });
});

describe('complete', () => {
  it('stores the real status code and the JSON body', async () => {
    const { store, calls } = makeStore({ executes: [1] });

    await complete(store, {
      scope: 'user-1:/things',
      key: 'k-1',
      requestHash: 'e'.repeat(64),
      responseCode: 201,
      responseBody: { created: true },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('execute');
    const sql = calls[0].query;
    expect(sql).toContain("SET status = 'COMPLETED'");
    expect(sql).toContain('response_code = $3');
    expect(sql).toContain('response_body = $4::jsonb');
    // the write is defensive: same hash, still IN_PROGRESS, still live
    expect(sql).toContain('request_hash = $5');
    expect(sql).toContain("status = 'IN_PROGRESS'");
    expect(sql).toContain('expires_at > now()');
    expect(calls[0].values).toEqual([
      'user-1:/things',
      'k-1',
      201,
      JSON.stringify({ created: true }),
      'e'.repeat(64),
    ]);
  });

  it('stores a null body for a body-less response', async () => {
    const { store, calls } = makeStore({ executes: [1] });
    await complete(store, {
      scope: 's',
      key: 'k',
      requestHash: 'f'.repeat(64),
      responseCode: 204,
      responseBody: undefined,
    });
    expect(calls[0].values[3]).toBe('null');
  });
});

describe('discard / purgeExpired', () => {
  it('deletes only the owned IN_PROGRESS row (retries start fresh)', async () => {
    const { store, calls } = makeStore({ executes: [1] });

    await discard(store, 'user-1:/things', 'k-1');

    expect(calls[0].op).toBe('execute');
    expect(calls[0].query).toContain('DELETE FROM idempotency_keys');
    expect(calls[0].query).toContain("WHERE \"scope\" = $1 AND \"key\" = $2");
    expect(calls[0].query).toContain("status = 'IN_PROGRESS'"); // completed rows are irreversible
    expect(calls[0].values).toEqual(['user-1:/things', 'k-1']);
  });

  it('performs the retention sweep over expired rows', async () => {
    const { store, calls } = makeStore({ executes: [3] });

    const removed = await purgeExpired(store);

    expect(removed).toBe(3);
    expect(calls[0].query).toContain('DELETE FROM idempotency_keys');
    expect(calls[0].query).toContain('expires_at <= now()');
  });
});
