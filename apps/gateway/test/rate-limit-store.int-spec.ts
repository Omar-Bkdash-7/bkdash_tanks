import { Redis } from 'ioredis';
import { startRedis, type StartedRedis } from '@bkdash/testing';
import { RedisThrottlerStorage } from '../src/throttle/redis-throttler.storage.js';
import {
  RedisRevocationStore,
} from '../src/revocation/redis-revocation.store.js';
import { revokedSidKey } from '../src/revocation/revocation.store.js';

/**
 * M1.8 verification on real Redis (docs/tasks/m1.md): the SHARED-STORE
 * behaviors that make the gateway's limits and revocations replica-proof —
 *
 * - the throttler's atomic counter (`rl:{scope}:{key}` by contract of
 *   docs/design/04-auth.md): window TTL armed, counter resets with the
 *   window, `isBlocked` decided by the store against `limit`;
 * - two storages pointed at ONE Redis counting the SAME key as ONE budget
 *   (the two-replica verify item, in-process);
 * - the revocation store: `revoked:sid:{sid}` / `revoked:user:{userId}`
 *   written with the access-token TTL (+skew buffer), both shapes seen by
 *   `isRevoked`, expiry rolling off, and FAIL-OPEN when Redis is dead.
 *
 * TTLs are tiny to keep the suite fast; the policy numbers themselves are
 * covered by the unit specs.
 */

const KEY = 'rl:general-ip:203.0.113.7';

describe('RedisThrottlerStorage (integration)', () => {
  let startedRedis: StartedRedis;
  let storage: RedisThrottlerStorage;
  let observer: Redis;

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-rate-limit-int' });
    storage = new RedisThrottlerStorage({ url: startedRedis.url });
    await storage.whenReady();
    observer = new Redis(startedRedis.url);
  });

  afterAll(async () => {
    await storage.close();
    observer.disconnect();
    await startedRedis.stop();
  });

  it('counts hits on the exact key handed to it (the rl:{scope}:{key} contract)', async () => {
    const first = await storage.increment(KEY, 10_000, 3, 0, 'default');
    expect(first.totalHits).toBe(1);
    expect(first.isBlocked).toBe(false);

    const second = await storage.increment(KEY, 10_000, 3, 0, 'default');
    expect(second.totalHits).toBe(2);
  });

  it('arms the window TTL on the first hit and reports the remaining time in SECONDS', async () => {
    const record = await storage.increment(KEY, 10_000, 100, 0, 'default');
    // ttl ms → timeToExpire seconds, rounded UP (never 0 while alive).
    expect(record.timeToExpire).toBeGreaterThanOrEqual(9);
    expect(record.timeToExpire).toBeLessThanOrEqual(10);
    expect(await observer.pttl(KEY)).toBeGreaterThan(0);
  });

  it('blocks at limit+1 — the store owns the isBlocked decision', async () => {
    const key = 'rl:general-user:018f0000-0000-7cc2-9d3e-0000000000aa';
    let record = null;
    for (let i = 0; i < 4; i++) {
      record = await storage.increment(key, 10_000, 3, 0, 'default');
    }
    expect(record?.totalHits).toBe(4);
    expect(record?.isBlocked).toBe(true);
    // Retry-After while blocked = the wait until the window rolls over.
    expect(record?.timeToBlockExpire).toBeGreaterThan(0);
  });

  it('the window rolls over: the counter resets to 1 after the TTL', async () => {
    const key = 'rl:otp-ip:203.0.113.99';
    await storage.increment(key, 300, 2, 0, 'otp');
    await storage.increment(key, 300, 2, 0, 'otp');
    const third = await storage.increment(key, 300, 2, 0, 'otp');
    expect(third.isBlocked).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 400));

    const fresh = await storage.increment(key, 300, 2, 0, 'otp');
    expect(fresh.totalHits).toBe(1);
    expect(fresh.isBlocked).toBe(false);
  });

  it('TWO storages over ONE Redis count ONE budget (the two-replica verify item)', async () => {
    const key = 'rl:general-ip:198.51.100.4';
    const replicaB = new RedisThrottlerStorage({ url: startedRedis.url });
    try {
      await replicaB.whenReady();
      await storage.increment(key, 60_000, 3, 0, 'default');
      await replicaB.increment(key, 60_000, 3, 0, 'default');
      const third = await storage.increment(key, 60_000, 3, 0, 'default');
      expect(third.totalHits).toBe(3);
      // Replica B's next hit is the 4th against the SHARED counter.
      const fourth = await replicaB.increment(key, 60_000, 3, 0, 'default');
      expect(fourth.totalHits).toBe(4);
      expect(fourth.isBlocked).toBe(true);
    } finally {
      replicaB.close();
    }
  });
});

describe('RedisRevocationStore (integration)', () => {
  let startedRedis: StartedRedis;
  let store: RedisRevocationStore;
  let observer: Redis;

  const SID = '018f0000-0000-7cc2-9d3e-0000000000b1';
  const SID2 = '018f0000-0000-7cc2-9d3e-0000000000b2';
  const USER = '018f0000-0000-7cc2-9d3e-0000000000c1';

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-revoke-int' });
    store = new RedisRevocationStore({ url: startedRedis.url });
    await store.whenReady();
    observer = new Redis(startedRedis.url);
  });

  afterAll(async () => {
    await store.close();
    observer.disconnect();
    await startedRedis.stop();
  });

  it('a {sid} revocation writes the design-verbatim key for the token lifetime (+skew buffer)', async () => {
    await store.revokeSid(SID, 660_000);

    expect(await observer.exists(revokedSidKey(SID))).toBe(1);
    // The exact TTL handed in (the +60s buffer is the consumer's job).
    const pttl = await observer.pttl(revokedSidKey(SID));
    expect(pttl).toBeGreaterThan(600_000);
    expect(await store.isRevoked(SID, USER)).toBe(true);
    // Another session of the same user is unaffected.
    expect(await store.isRevoked(SID2, USER)).toBe(false);
  });

  it('a {userId} revocation (suspension) covers EVERY session of that user', async () => {
    await store.revokeUser(USER, 660_000);

    expect(await store.isRevoked(SID2, USER)).toBe(true);
    expect(await store.isRevoked(SID, USER)).toBe(true);
    // One pipelined round-trip asks both families — and an unrelated user
    // stays clean.
    expect(
      await store.isRevoked(SID2, '018f0000-0000-7cc2-9d3e-0000000000c2'),
    ).toBe(false);
  });

  it('the revocation EXPIRES with its TTL', async () => {
    // A fresh user so the still-armed user key of the previous test cannot
    // mask the sid key's expiry (isRevoked answers OR over both families).
    const otherUser = '018f0000-0000-7cc2-9d3e-0000000000c9';
    await store.revokeSid(SID2, 100);
    expect(await store.isRevoked(SID2, otherUser)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await store.isRevoked(SID2, otherUser)).toBe(false);
  });

  it('FAILS OPEN when Redis is unreachable (availability first)', async () => {
    // A closed port: commands reject immediately (the offline queue is
    // disabled) — the store catches and answers false.
    const dead = new RedisRevocationStore({ url: 'redis://127.0.0.1:1/0' });
    try {
      expect(await dead.isRevoked(SID, USER)).toBe(false);
    } finally {
      dead.close();
    }
  });
});
