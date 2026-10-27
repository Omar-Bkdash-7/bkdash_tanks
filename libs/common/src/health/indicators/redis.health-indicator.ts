import { Redis } from 'ioredis';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { HealthIndicatorResult } from '@nestjs/terminus';
import type { ReadinessIndicator } from '../readiness.js';

/**
 * Readiness indicator for Redis: opens an ephemeral ioredis client, expects
 * `PONG` for PING, and disconnects even when the attempt times out.
 */
export class RedisHealthIndicator implements ReadinessIndicator {
  readonly key = 'redis' as const;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly redisUrl: string,
    private readonly timeoutMs: number = 2_000,
  ) {}

  check(): PromiseLike<HealthIndicatorResult> {
    return this.healthIndicatorService
      .check(this.key)
      .attempt(async ({ signal }) => {
        const client = new Redis(this.redisUrl, {
          lazyConnect: true,
          connectTimeout: this.timeoutMs,
          maxRetriesPerRequest: 1,
          retryStrategy: () => null,
        });
        // Avoid an unhandled 'error' event on connect failures.
        client.on('error', () => undefined);
        const onAbort = () => client.disconnect();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          await client.connect();
          const reply = await client.ping();
          if (reply !== 'PONG') {
            throw new Error(`unexpected PING reply: ${String(reply)}`);
          }
        } finally {
          client.disconnect();
        }
      })
      .withTimeout(this.timeoutMs);
  }
}
