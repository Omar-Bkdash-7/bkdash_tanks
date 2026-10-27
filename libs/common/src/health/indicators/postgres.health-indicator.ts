import { Pool } from 'pg';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { HealthIndicatorResult } from '@nestjs/terminus';
import type { ReadinessIndicator } from '../readiness.js';

/**
 * Readiness indicator for PostgreSQL: runs `SELECT 1` through an ephemeral
 * single-connection pool so a stopped database is reported `down` (503) and a
 * running one `up` (200). The ephemeral pool is always torn down, even on
 * timeouts, so no sockets leak.
 */
export class PostgresHealthIndicator implements ReadinessIndicator {
  /** The key published in the health-check payload. */
  readonly key = 'postgres' as const;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly connectionString: string,
    private readonly timeoutMs: number = 2_000,
  ) {}

  check(): PromiseLike<HealthIndicatorResult> {
    return this.healthIndicatorService
      .check(this.key)
      .attempt(async ({ signal }) => {
        const pool = new Pool({
          connectionString: this.connectionString,
          max: 1,
          // Guard against the connect phase ignoring the outer timeout.
          connectionTimeoutMillis: this.timeoutMs,
          application_name: 'bkdash-health-check',
        });
        const onAbort = () => {
          // Release in-flight work when the outer attempt timeout fires.
          pool.end().catch(() => undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          await pool.query('SELECT 1');
        } finally {
          pool.end().catch(() => undefined);
        }
      })
      .withTimeout(this.timeoutMs);
  }
}
