import { describe, it, expect } from 'vitest';
import {
  InMemoryRevocationStore,
  revokedSidKey,
  revokedUserKey,
  revocationTtlMs,
} from './revocation.store.js';

/**
 * The revocation storage boundary (the Redis implementation is exercised
 * end-to-end by the revocation e2e; this suite pins the CONTRACT: the key
 * formats, the TTL sizing and the in-memory implementation's decisions).
 */

const SID = '018f0000-0000-7cc2-9d3e-000000000001';
const USER = '018f0000-0000-7cc2-9d3e-000000000002';

describe('the design keys', () => {
  it('the sid key is the design-verbatim revoked:sid:{sid}', () => {
    expect(revokedSidKey(SID)).toBe(`revoked:sid:${SID}`);
  });

  it('the user key is the {userId} event shape: revoked:user:{userId}', () => {
    expect(revokedUserKey(USER)).toBe(`revoked:user:${USER}`);
  });

  it('the TTL is the access-token lifetime plus a skew buffer (long side)', () => {
    // Rule 4: 600-900s. The buffer err long: an expired token fails
    // verification anyway (overshooting is free), a short TTL would let a
    // still-valid revoked token back in.
    expect(revocationTtlMs(600)).toBe(660_000);
    expect(revocationTtlMs(900)).toBe(960_000);
  });
});

describe('InMemoryRevocationStore', () => {
  it('a revoked SID rejects that session; another session of the same user passes', async () => {
    const store = new InMemoryRevocationStore();
    const otherSid = '018f0000-0000-7cc2-9d3e-000000000003';

    await store.revokeSid(SID, 60_000);

    expect(await store.isRevoked(SID, USER)).toBe(true);
    expect(await store.isRevoked(otherSid, USER)).toBe(false);
  });

  it('a revoked USER rejects EVERY session of that user (the {userId} shape)', async () => {
    const store = new InMemoryRevocationStore();
    const anySid = '018f0000-0000-7cc2-9d3e-000000000003';

    await store.revokeUser(USER, 60_000);

    expect(await store.isRevoked(anySid, USER)).toBe(true);
  });

  it('the revocation EXPIRES with its TTL (the access-token lifetime)', async () => {
    const store = new InMemoryRevocationStore();

    await store.revokeSid(SID, -1); // Already past.

    expect(await store.isRevoked(SID, USER)).toBe(false);
  });
});
