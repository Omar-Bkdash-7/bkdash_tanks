import {
  eventEnvelopeSchema,
  parseEventName,
  type EventEnvelope,
} from '@bkdash/contracts';
import type { RawSqlTransactionalClient } from './client.js';

/**
 * The outbox worker (docs/design/16-libs.md "outbox"):

 * - polls every second (`pollIntervalMs`, configurable in tests),
 * - in ONE interactive transaction selects due rows with
 *   `FOR UPDATE SKIP LOCKED` (`published_at IS NULL`, `next_attempt_at` due,
 *   ordered by `occurred_at`, small batch), publishes each with **confirm**
 *   and marks it published — holding the row locks across the broker
 *   round-trip is what makes "two workers never publish the same row at
 *   once" hold,
 * - maps the raw snake_case result columns explicitly,
 * - on failure increments `attempts` and sets `next_attempt_at` with a
 *   backoff of 5 s, 30 s, 5 min, 30 min, 2 h (configurable in tests),
 * - stops gracefully: `stop()` waits for the in-flight drain.
 */

export interface OutboxPublisher {
  /** The `EventPublisher.publish` shape (`@bkdash/messaging`); await confirms. */
  publish(envelope: EventEnvelope): Promise<void>;
}

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_BATCH_SIZE = 50;
export const DEFAULT_BACKOFF_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 300_000, 1_800_000, 7_200_000,
];

export interface OutboxWorkerOptions {
  client: RawSqlTransactionalClient;
  publisher: OutboxPublisher;
  /** Rows per interactive transaction ("small batches"). Default 50. */
  batchSize?: number;
  /** Poll cadence. Default 1 s; tests use a few milliseconds. */
  pollIntervalMs?: number;
  /** Failure backoff ladder, indexed by the attempts that already failed. */
  backoffDelaysMs?: readonly number[];
  /** Unexpected failures (broken transaction/connection) surface here. */
  onError?: (error: unknown) => void;
}

/** Raw snake_case columns of the due-rows SELECT (03-common-tables.md). */
interface OutboxRawRow {
  id: string;
  type: string;
  version: number | string;
  payload: unknown;
  headers: unknown;
  occurred_at: Date | string;
  attempts: number | string;
}

interface OutboxHeaderJson {
  correlationId?: string;
  causationId?: string;
  actor?: EventEnvelope['actor'];
}

const SELECT_DUE_SQL = `
SELECT id, type, version, payload, headers, occurred_at, attempts
FROM outbox_events
WHERE published_at IS NULL
  AND (next_attempt_at IS NULL OR next_attempt_at <= now())
ORDER BY occurred_at
LIMIT $1
FOR UPDATE SKIP LOCKED
`.trim();

const MARK_PUBLISHED_SQL = `
UPDATE outbox_events
SET published_at = now(), last_error = NULL
WHERE id = $1::uuid
`.trim();

const RECORD_FAILURE_SQL = `
UPDATE outbox_events
SET attempts = attempts + 1, next_attempt_at = $2::timestamptz, last_error = $3
WHERE id = $1::uuid
`.trim();

export class OutboxWorker {
  private readonly client: RawSqlTransactionalClient;
  private readonly publisher: OutboxPublisher;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly backoffDelaysMs: readonly number[];
  private readonly onError?: (error: unknown) => void;

  private running = false;
  private loop: Promise<void> | null = null;
  private inFlight: Promise<unknown> | null = null;
  private shutdown: Promise<void> | null = null;
  private shutdownResolve: (() => void) | null = null;

  constructor(options: OutboxWorkerOptions) {
    this.client = options.client;
    this.publisher = options.publisher;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.backoffDelaysMs = options.backoffDelaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
    this.onError = options.onError;
  }

  /** Starts the poll loop; the first drain runs immediately. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.shutdown = new Promise<void>((resolve) => {
      this.shutdownResolve = resolve;
    });
    this.loop = (async () => {
      while (this.running) {
        this.inFlight = this.drainOnce().catch((error: unknown) => {
          // The bulk of the drain is per-row failure bookkeeping; an error
          // here means the transaction/connection itself is broken.
          this.onError?.(error);
        });
        await this.inFlight;
        if (!this.running) break;
        // Sleep interruptibly so stop() is snappy even with long intervals.
        const deadline = Date.now() + this.pollIntervalMs;
        while (this.running && Date.now() < deadline) {
          await Promise.race([
            new Promise((resolve) => setTimeout(resolve, Math.min(25, this.pollIntervalMs))),
            this.shutdown,
          ]);
        }
      }
    })();
  }

  /** Stops gracefully: no new drain starts, the in-flight one completes. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.shutdownResolve?.();
    if (this.inFlight !== null) await this.inFlight;
    await this.loop;
  }

  /**
   * One poll cycle: one interactive transaction that locks the due rows,
   * publishes each with confirm and marks it published (or records the
   * failure with backoff). Returns the number of rows handled.
   */
  async drainOnce(): Promise<number> {
    return this.client.$transaction(
      async (tx) => {
        const rows = (await tx.$queryRawUnsafe(
          SELECT_DUE_SQL,
          this.batchSize,
        )) as unknown as OutboxRawRow[];

        for (const row of rows) {
          try {
            const envelope = this.toEnvelope(row);
            // Publish with confirm FIRST, mark SECOND — a crash between the
            // two is safe (the row publishes again; consumers dedupe).
            await this.publisher.publish(envelope);
            await tx.$executeRawUnsafe(MARK_PUBLISHED_SQL, envelope.id);
          } catch (error) {
            const attempts = Number(row.attempts);
            const delayMs =
              this.backoffDelaysMs[
                Math.min(attempts, this.backoffDelaysMs.length - 1)
              ];
            await tx.$executeRawUnsafe(
              RECORD_FAILURE_SQL,
              String(row.id),
              // Host clock decides the next attempt; Postgres clock only
              // filters due rows (`next_attempt_at <= now()`).
              new Date(Date.now() + delayMs),
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return rows.length;
      },
      {
        // The transaction holds row locks across the broker round-trips for
        // the whole small batch; give it a generous window.
        maxWait: 5_000,
        timeout: 30_000,
      },
    );
  }

  /**
   * Maps the raw snake_case row to the validated envelope. `producer` is the
   * first segment of `type` (the envelope contract of 12-events.md).
   */
  private toEnvelope(row: OutboxRawRow): EventEnvelope {
    const headers = (row.headers ?? {}) as OutboxHeaderJson;
    return eventEnvelopeSchema.parse({
      id: String(row.id),
      type: String(row.type),
      version: Number(row.version),
      occurredAt:
        row.occurred_at instanceof Date
          ? row.occurred_at.toISOString()
          : new Date(String(row.occurred_at)).toISOString(),
      producer: parseEventName(String(row.type))?.producer ?? '',
      correlationId: String(headers.correlationId ?? ''),
      causationId:
        headers.causationId === undefined ? undefined : String(headers.causationId),
      actor: headers.actor ?? {},
      data: (row.payload ?? {}) as Record<string, unknown>,
    });
  }
}
