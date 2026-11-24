import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import { LOGGER } from '../logging/logging.module.js';
import { outboxOldestUnpublishedSeconds } from './metrics.js';

export const OUTBOX_METRICS_DATABASE_URL = 'OUTBOX_METRICS_DATABASE_URL';
export const OUTBOX_METRICS_INTERVAL_MS = 'OUTBOX_METRICS_INTERVAL_MS';

const DEFAULT_INTERVAL_MS = 15_000;

const OLDEST_UNPUBLISHED_SQL = `
SELECT extract(epoch FROM now() - min(occurred_at)) AS age
FROM outbox_events
WHERE published_at IS NULL
`.trim();

/**
 * Samples `outbox_events` while the app runs and publishes
 * `bkdash_outbox_oldest_unpublished_seconds` (M6.9).
 *
 * It reads the table with its own `pg` pool rather than through Prisma: the
 * gauge is one aggregate, and a scraper must not compete with the request
 * path for Prisma's connections. A failed sample (database restarting) keeps
 * the previous value and logs once per failure at debug — the readiness probe
 * is what reports a lost database; this gauge must not turn into a second one.
 */
@Injectable()
export class OutboxAgeCollector implements OnModuleInit, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private pool?: import('pg').Pool;
  private warned = false;

  constructor(
    @Inject(OUTBOX_METRICS_DATABASE_URL) private readonly url: string,
    @Optional()
    @Inject(OUTBOX_METRICS_INTERVAL_MS)
    private readonly intervalMs: number = DEFAULT_INTERVAL_MS,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    const { default: pg } = await import('pg');
    this.pool = new pg.Pool({ connectionString: this.url, max: 1 });
    await this.sample();
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.pool?.end().catch(() => undefined);
  }

  private async sample(): Promise<void> {
    if (!this.pool) return;
    try {
      const result = await this.pool.query<{ age: string | null }>(
        OLDEST_UNPUBLISHED_SQL,
      );
      const age = result.rows[0]?.age;
      outboxOldestUnpublishedSeconds.set(age === null || age === undefined ? 0 : Number(age));
      this.warned = false;
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger?.debug(
          { error },
          'outbox age sample failed; keeping the previous value',
        );
      }
    }
  }
}
