import { describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '@bkdash/contracts';
import type { RawSqlClient, RawSqlTransactionalClient } from './client.js';
import {
  OutboxWorker,
  type OutboxPublisher,
  type OutboxWorkerOptions,
} from './outbox.worker.js';

interface RowState {
  id: string;
  type: string;
  version: number;
  payload: Record<string, unknown>;
  headers: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
  next_attempt_at: number | null;
  published_at: number | null;
  last_error: string | null;
}

/** Interactive raw-SQL client double over an in-memory outbox table. */
function makeFakeDb() {
  const rows: RowState[] = [];
  const selects: { query: string; values: unknown[] }[] = [];
  const updates: { query: string; values: unknown[] }[] = [];
  const txOptions: Array<{ maxWait?: number; timeout?: number }> = [];
  let now: number = Date.parse('2026-11-02T09:00:00.000Z');

  function selectDue(query: string, values: unknown[]): RowState[] {
    selects.push({ query, values });
    const batch = Number(values[0]);
    return rows
      .filter((row) => row.published_at === null)
      .filter((row) => row.next_attempt_at === null || row.next_attempt_at <= now)
      .sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime())
      .slice(0, batch);
  }

  function applyUpdate(query: string, values: unknown[]): void {
    updates.push({ query, values });
    const id = String(values[0]);
    const row = rows.find((r) => r.id === id)!;
    if (query.includes('published_at = now()')) {
      row.published_at = now;
      return;
    }
    // failure bookkeeping
    row.attempts += 1;
    row.next_attempt_at = (values[1] as Date).getTime();
    row.last_error = String(values[2]);
  }

  const tx: RawSqlClient = {
    $queryRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      if (query.includes('FROM outbox_events')) {
        return selectDue(query, values).map((row) => ({
          id: row.id,
          type: row.type,
          version: row.version,
          payload: structuredClone(row.payload),
          headers: structuredClone(row.headers),
          occurred_at: row.occurred_at,
          attempts: row.attempts,
        }));
      }
      return [];
    }),
    $executeRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      applyUpdate(query, values);
      return 1;
    }),
  };

  const client = {
    $queryRawUnsafe: tx.$queryRawUnsafe,
    $executeRawUnsafe: tx.$executeRawUnsafe,
    $transaction: vi.fn(async <R>(
      fn: (tx: RawSqlClient) => Promise<R>,
      options: { maxWait?: number; timeout?: number } | undefined,
    ) => {
      txOptions.push(options ?? {});
      return fn(tx);
    }),
  };

  return { rows, selects, updates, txOptions, client, tx, setNow: (t: number) => (now = t), advance: (ms: number) => (now += ms), getNow: () => now };
}

function makePublisher(): {
  publisher: OutboxPublisher;
  published: EventEnvelope[];
  /** Mutate this to make the next N confirms fail on the broker. */
  refuser: { refusals: number };
} {
  const published: EventEnvelope[] = [];
  const refuser = { refusals: 0 };
  const publisher: OutboxPublisher = {
    publish: vi.fn(async (envelope: EventEnvelope) => {
      if (refuser.refusals > 0) {
        refuser.refusals -= 1;
        published.push(envelope); // publish executed; the confirm never comes
        throw new Error(`publish refused (${refuser.refusals + 1} left)`);
      }
      published.push(envelope);
    }),
  };
  return { publisher, published, refuser };
}

function rows(fixture: Partial<RowState> = {}): Omit<RowState, 'id'> &
  Pick<RowState, 'id'> {
  return {
    id: '01a19104-8651-78a5-bbd6-dc8a35ffadb0',
    type: 't.unit.event-created.v1',
    version: 1,
    payload: { amountBase: '7500000' },
    headers: { correlationId: 'corr-1', actor: { role: 'clerk' } },
    occurred_at: new Date(Date.parse('2026-11-02T09:00:00.000Z')),
    attempts: 0,
    next_attempt_at: null,
    published_at: null,
    last_error: null,
    ...fixture,
  };
}

function makeWorker(
  db: ReturnType<typeof makeFakeDb>,
  publisher: OutboxPublisher,
  overrides: Partial<OutboxWorkerOptions> = {},
): OutboxWorker {
  return new OutboxWorker({
    client: db.client as never,
    publisher,
    batchSize: 50,
    pollIntervalMs: 20,
    backoffDelaysMs: [5_000, 30_000, 300_000],
    ...overrides,
  });
}

describe('OutboxWorker.drainOnce', () => {
  it('runs one interactive transaction selecting due rows with SKIP LOCKED', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    const worker = makeWorker(db, makePublisher().publisher);

    const handled = await worker.drainOnce();

    expect(handled).toBe(1);
    expect(db.txOptions).toEqual([{ maxWait: 5_000, timeout: 30_000 }]);
    const [select] = db.selects;
    expect(select.query).toContain('published_at IS NULL');
    expect(select.query).toContain('(next_attempt_at IS NULL OR next_attempt_at <= now())');
    expect(select.query).toContain('ORDER BY occurred_at');
    expect(select.query).toContain('LIMIT $1');
    expect(select.query).toContain('FOR UPDATE SKIP LOCKED');
    expect(select.values[0]).toBe(50); // small batch
  });

  it('maps snake_case rows to envelopes', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows({
        type: 'tunit.event-created.v1',
        headers: {
          correlationId: 'corr-42',
          causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
          actor: { role: 'clerk' },
        },
      }),
    );
    const { publisher, published } = makePublisher();
    await makeWorker(db, publisher).drainOnce();

    expect(published).toEqual([
      expect.objectContaining({
        id: db.rows[0].id,
        type: 'tunit.event-created.v1',
        version: 1,
        producer: 'tunit', // first segment of type
        correlationId: 'corr-42',
        causationId: '01a19104-8651-78a5-bbd6-dc8a35ffadb8',
        actor: { role: 'clerk' },
        data: { amountBase: '7500000' },
        occurredAt: '2026-11-02T09:00:00.000Z',
      } satisfies Partial<EventEnvelope>),
    ]);
  });

  it('publishes with confirm and only then marks the row published', async () => {
    const db = makeFakeDb();
    db.rows.push(rows(), rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }));
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher, { batchSize: 50 });

    await worker.drainOnce();

    expect(db.updates.filter((u) => u.query.includes('published_at'))).toHaveLength(2);
    for (const r of db.rows) {
      expect(r.published_at).not.toBeNull();
      expect(r.last_error).toBeNull();
    }
  });

  it('records failed publishes with attempts + backoff, in the same transaction', async () => {
    const db = makeFakeDb();
    db.rows.push(rows(), rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1', attempts: 2 }));
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    const worker = makeWorker(db, fake.publisher);

    await worker.drainOnce();

    const failure = db.updates.find((u) => !u.query.includes('published_at = now()'));
    expect(failure).toBeDefined();
    expect(failure?.query).toContain('attempts = attempts + 1');
    expect(failure?.query).toContain('next_attempt_at = $2::timestamptz');
    expect(failure?.query).toContain('last_error = $3');

    const failed = db.rows[0];
    expect(failed.attempts).toBe(1);
    expect(failed.last_error).toBe('publish refused (1 left)');
    // attempt 1 → backoff step 0 (5 s) of the configured ladder
    const delay = failed.next_attempt_at! - Date.now();
    expect(delay).toBeGreaterThan(4_000);
    expect(delay).toBeLessThanOrEqual(5_000);

    // the peer row was still published
    expect(db.rows[1].published_at).not.toBeNull();
  });
  it('clamps the backoff ladder at its last entry', async () => {
    const db = makeFakeDb();
    db.rows.push(rows({ attempts: 99 })); // exhausted queue row
    const fake = makePublisher();
    fake.refuser.refusals = 1;
    await makeWorker(db, fake.publisher).drainOnce();

    const delay = db.rows[0].next_attempt_at! - Date.now();
    expect(delay).toBeGreaterThan(299_000 - 1_000);
    expect(delay).toBeLessThanOrEqual(300_000);
  });

  it('putting a malformed row through the failure path keeps the batch alive', async () => {
    const db = makeFakeDb();
    db.rows.push(rows({ type: 'garbage' }), rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }));
    const { publisher } = makePublisher();
    await makeWorker(db, publisher).drainOnce();

    const failure = db.updates.find((u) => !u.query.includes('published_at = now()'));
    expect(failure?.values[2]).toContain('type'); // the envelope schema complains
    expect(publisher.publish).toHaveBeenCalledTimes(1); // only the valid row
    expect(db.rows[0].attempts).toBe(1);
    expect(db.rows[0].published_at).toBeNull();
  });

  it('only drains rows whose next_attempt_at is due', async () => {
    const db = makeFakeDb();
    db.rows.push(
      rows(),
      rows({ id: '01a19104-8651-78a5-bbd6-dc8a35ffadb1' }),
    );
    // On the FAKE clock the second row waits 60 s.
    db.rows[1].next_attempt_at = db.getNow() + 60_000;
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher);

    expect(await worker.drainOnce()).toBe(1); // only the due one
    db.advance(300_000); // backoff window elapsed on the fake clock
    db.rows[1].attempts = 1;
    expect(await worker.drainOnce()).toBe(1); // due after backoff, retries
    expect(publisher.publish).toHaveBeenCalledTimes(2);
  });

  it('drains in small batches, oldest first', async () => {
    const db = makeFakeDb();
    for (let i = 0; i < 7; i++) {
      db.rows.push(rows({ id: `01a19104-8651-78a5-bbd6-dc8a35ffadb${i}`, occurred_at: new Date(Date.parse('2026-11-02T09:00:01.000Z') - i) }));
    }
    const { publisher, published } = makePublisher();
    const worker = makeWorker(db, publisher, { batchSize: 3 });

    expect(await worker.drainOnce()).toBe(3);
    expect(await worker.drainOnce()).toBe(3);
    expect(await worker.drainOnce()).toBe(1);
    expect(await worker.drainOnce()).toBe(0);
    expect(published.map((envelope) => envelope.id)).toEqual(
      [...db.rows]
        .sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime())
        .map((r) => r.id), // ascending occurred_at (oldest first) across batches
    );
  });
});

describe('OutboxWorker loop', () => {
  it('polls continuously until stop(), then drains no more', async () => {
    const db = makeFakeDb();
    const { publisher } = makePublisher();
    const worker = makeWorker(db, publisher, { pollIntervalMs: 20 });

    worker.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await worker.stop();

    const inflightDrains = db.txOptions.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(db.txOptions.length).toBe(inflightDrains); // nothing new after stop
  });

  it('stop() is graceful: it waits for the in-flight drain', async () => {
    const db = makeFakeDb();
    db.rows.push(rows());
    // A publisher whose confirm the broker is slow to send.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publisher: OutboxPublisher = {
      publish: vi.fn(async (envelope) => {
        await gate;
        // side effect: mark handled by the plain fake publisher path
        void envelope;
      }),
    };
    const worker = makeWorker(db, publisher);

    worker.start();
    await vi.waitFor(() => expect(publisher.publish).toHaveBeenCalled());
    const stopped = worker.stop();
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false); // still inside the unpublished drain
    release();
    await stopped;
    expect(settled).toBe(true);
  });

  it('surfaces broken transactions through onError and keeps polling', async () => {
    const failing = {
      $queryRawUnsafe: vi.fn(async () => []),
      $executeRawUnsafe: vi.fn(async () => 1),
      $transaction: vi.fn(async () => {
        throw new Error('connection dead');
      }),
    } as unknown as RawSqlTransactionalClient;
    const onError = vi.fn();
    const worker = new OutboxWorker({
      client: failing,
      publisher: makePublisher().publisher,
      pollIntervalMs: 20,
      onError,
    });

    worker.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    await worker.stop();
    expect(String(onError.mock.calls[0][0])).toContain('connection dead');
  });
});
