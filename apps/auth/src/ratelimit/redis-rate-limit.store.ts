import { Redis } from 'ioredis';
import type { OnApplicationShutdown } from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import {
  rateLimitKey,
  type AuthRateLimitStore,
  type RateLimitVerdict,
} from './rate-limit.store.js';

/**
 * Type declarations for the command defined in the constructor with
 * `defineCommand` (custom Lua commands are not generated typing friends —
 * the same pattern as auth's RedisOtpStore).
 */
declare module 'ioredis' {
  interface RedisCommander {
    authRateLimitHit(key: string, windowMs: string): Promise<[number, number]>;
  }
}

/**
 * ONE atomic script per request: INCR the window counter, arm the window
 * TTL on its first hit, defensively re-arm a TTL-less key, and report the
 * remaining PTTL. Atomicity is the correctness condition (a torn INCR
 * without TTL would be an immortal counter bricking the identity — the
 * gateway's throttler script carries the same lesson).
 */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {count, pttl}
`;

/**
 * The Redis-backed auth rate-limit store (docs/tasks/m1.md M1.8): keys
 * `rl:{scope}:{key}` verbatim, fixed-window counters shared by every auth
 * replica (Redis 6380 of the compose stack).
 *
 * Every operation FAILS OPEN on a Redis error (a warn log, then "allowed"):
 * this limiter is a defense-in-depth damper for the notification pipeline
 * and the users table — an outage must not turn it into a full login or
 * registration outage. The count-and-rule per request rides one script so
 * two auth replicas never disagree about a window.
 */
export class RedisRateLimitStore
  implements AuthRateLimitStore, OnApplicationShutdown
{
  private readonly redis: Redis;

  constructor(
    options: { url: string },
    private readonly logger?: PinoLogger,
  ) {
    this.redis = new Redis(options.url, {
      // The limiter sits on the login path; a dead Redis must not hang
      // requests behind endless retries.
      maxRetriesPerRequest: 2,
      connectTimeout: 5_000,
      enableOfflineQueue: false,
    });
    this.redis.defineCommand('authRateLimitHit', {
      numberOfKeys: 1,
      lua: HIT_SCRIPT,
    });
  }

  /** Closes the connection (app shutdown via the runner's lifecycle). */
  close(): void {
    this.redis.disconnect();
  }

  /** Nest shutdown hook (the instance is a registered provider). */
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }

  /**
   * Resolves once the connection is established (boot probe): with the
   * offline queue DISABLED a command fired before the handshake completes
   * rejects immediately — a boot path that wants a wrong URL to fail fast
   * awaits this, and so do the int-specs.
   */
  whenReady(): Promise<void> {
    if (this.redis.status === 'ready') {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.redis.off('ready', onReady);
        this.redis.off('error', onError);
      };
      const onReady = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      this.redis.once('ready', onReady);
      this.redis.once('error', onError);
    });
  }

  async hit(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitVerdict> {
    const key = rateLimitKey(scope, identity);
    try {
      const [count, pttl] = await this.redis.authRateLimitHit(
        key,
        String(windowMs),
      );
      const totalHits = Number(count);
      const allowed = totalHits <= limit;
      return {
        allowed,
        totalHits,
        retryAfterMs: allowed ? 0 : Math.max(1, Math.ceil(Number(pttl))),
      };
    } catch (error) {
      this.logger?.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'auth.rate_limit.unavailable',
      );
      return { allowed: true, totalHits: 0, retryAfterMs: 0 };
    }
  }
}
