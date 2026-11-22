import { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';

/**
 * The short cache in front of the finance reports (M5.9.1, "with a short Redis
 * cache"). A period report reads the whole `daily_metrics` and
 * `ledger_entries` of its range, and a dashboard refreshes it far more often
 * than the numbers move, so the answer is kept for a few seconds.
 *
 * The cache is not a source of truth: a miss, a Redis outage or a value that
 * is not the JSON the contracts mint simply means the report is computed
 * again. That is why the Redis implementation fails open on both reads and
 * writes — losing a cache must never lose a report.
 */
export const REPORT_CACHE_TTL_SECONDS = 30;

export interface ReportCachePort {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

/** The production cache: one key per report and period, expiring on its own. */
export class RedisReportCache implements ReportCachePort, OnApplicationShutdown {
  private readonly redis: Redis;

  constructor(
    options: { url: string },
    private readonly logger?: PinoLogger,
  ) {
    // Offline queue disabled: a cache read must answer now (or not at all),
    // never wait for a handshake that is not there (the revocation store's
    // rule).
    this.redis = new Redis(options.url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 5_000,
      enableOfflineQueue: false,
    });
    this.redis.on('error', (error: Error) => {
      this.logger?.warn({ err: error.message }, 'gateway.report_cache.error');
    });
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.redis.get(key);
    } catch (error) {
      this.logger?.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'gateway.report_cache.read_failed',
      );
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      await this.redis.set(key, value, 'EX', ttlSeconds);
    } catch (error) {
      this.logger?.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'gateway.report_cache.write_failed',
      );
    }
  }

  /** Nest shutdown hook (registered as a provider instance). */
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}

/**
 * The cache of a host without Redis (the e2e suites and a bare local boot):
 * same port, same expiry, one process's memory. Not a production fallback —
 * `AppModule` requires Redis there.
 */
export class MemoryReportCache implements ReportCachePort {
  private readonly entries = new Map<
    string,
    { expiresAt: number; value: string }
  >();

  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      expiresAt: Date.now() + ttlSeconds * 1_000,
      value,
    });
  }
}
