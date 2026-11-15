import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { startRedis, type StartedRedis } from '@bkdash/testing';
import { RedisRateLimitStore } from '../src/ratelimit/redis-rate-limit.store.js';
import { rateLimitKey } from '../src/ratelimit/rate-limit.store.js';

/**
 * M1.8 verification on real Redis (docs/tasks/m1.md): the auth-side
 * per-identity damper — the `rl:{scope}:{key}` counter formats, the block
 * at `limit`, the window rollover, and FAIL-OPEN when Redis is dead
 * (an outage must never become a login/registration outage).
 *
 * The email identity is the SAME sha256 hex the OTP keys use — observed
 * here as the exact key format (docs/design/04-auth.md).
 */

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const EMAIL = 'flood@bkdash.example';
const PHONE = '+9647709999999';

describe('RedisRateLimitStore (integration)', () => {
  let startedRedis: StartedRedis;
  let store: RedisRateLimitStore;
  let observer: Redis;

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'auth-ratelimit-int' });
    store = new RedisRateLimitStore({ url: startedRedis.url });
    await store.whenReady();
    observer = new Redis(startedRedis.url);
  });

  afterAll(async () => {
    await store.close();
    observer.disconnect();
    await startedRedis.stop();
  });

  it('counts on rl:{scope}:{identity} — the otp-email scope keys the hashed address', async () => {
    const verdict = await store.hit(
      'otp-email',
      sha256Hex(EMAIL),
      5,
      60_000,
    );

    expect(verdict.allowed).toBe(true);
    expect(verdict.totalHits).toBe(1);
    expect(await observer.exists(`rl:otp-email:${sha256Hex(EMAIL)}`)).toBe(1);
    // The window TTL is armed from the first hit (no immortal counters).
    expect(await observer.pttl(`rl:otp-email:${sha256Hex(EMAIL)}`)).toBeGreaterThan(0);
  });

  it('blocks at limit+1 and reports the wait in milliseconds', async () => {
    const scope = 'register-phone';
    for (let i = 0; i < 5; i++) {
      const verdict = await store.hit(scope, PHONE, 5, 60_000);
      expect(verdict.allowed).toBe(true);
    }
    const sixth = await store.hit(scope, PHONE, 5, 60_000);
    expect(sixth.allowed).toBe(false);
    expect(sixth.totalHits).toBe(6);
    expect(sixth.retryAfterMs).toBeGreaterThan(0);
    expect(sixth.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('the window rolls over: the counter resets after the TTL', async () => {
    const key = rateLimitKey('register-email', sha256Hex('short@example.com'));
    await store.hit('register-email', sha256Hex('short@example.com'), 1, 300);
    const blocked = await store.hit(
      'register-email',
      sha256Hex('short@example.com'),
      1,
      300,
    );
    expect(blocked.allowed).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await observer.exists(key)).toBe(0);
    const fresh = await store.hit(
      'register-email',
      sha256Hex('short@example.com'),
      1,
      300,
    );
    expect(fresh.allowed).toBe(true);
    expect(fresh.totalHits).toBe(1);
  });

  it('a different identity has its own budget (same scope, same Redis)', async () => {
    const verdict = await store.hit(
      'otp-email',
      sha256Hex('other@bkdash.example'),
      1,
      60_000,
    );
    expect(verdict.allowed).toBe(true);
  });

  it('FAILS OPEN when Redis is unreachable (availability first)', async () => {
    const dead = new RedisRateLimitStore({ url: 'redis://127.0.0.1:1/0' });
    try {
      const verdict = await dead.hit('otp-email', 'identity', 1, 60_000);
      expect(verdict.allowed).toBe(true);
    } finally {
      dead.close();
    }
  });
});
