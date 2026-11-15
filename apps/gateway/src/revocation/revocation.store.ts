/**
 * Storage boundary of the gateway's session revocation (docs/tasks/m1.md
 * M1.8; docs/design/04-auth.md Redis keys): the JWT guard asks ONE question
 * per authenticated request — "is this session or this USER revoked?" — and
 * the store owns the keys and their TTLs.
 *
 * Two revocation shapes exist because `auth.session.revoked` has two
 * (docs/design, M1.5): `{sid}` (logout, token reuse — one session) and
 * `{userId}` (suspension via revokeAllSessions — the publisher CANNOT
 * enumerate the victim's sids). The user shape is a SECOND key family,
 * `revoked:user:{userId}`: the design's table fixes
 * `revoked:sid:{sid}` for the sid shape; the guard checks BOTH.
 */

/**
 * `revoked:sid:{sid}` — the design-verbatim key of the sid shape.
 */
export function revokedSidKey(sid: string): string {
  return `revoked:sid:${sid}`;
}

/**
 * `revoked:user:{userId}` — the user shape of the SAME event: written when
 * the publisher could only name the USER (suspension), checked for every
 * request of that user.
 */
export function revokedUserKey(userId: string): string {
  return `revoked:user:${userId}`;
}

/**
 * How long a revocation key must live: the ACCESS-TOKEN lifetime (rule 4:
 * 10-15 min) plus a clock-skew buffer. Overshooting is FREE (an expired
 * token fails verification regardless of the flag); undershooting would
 * let a still-valid token of a revoked session back in — so the buffer
 * err on the long side.
 */
export function revocationTtlMs(accessTokenTtlSeconds: number): number {
  return (accessTokenTtlSeconds + 60) * 1000;
}

export interface SessionRevocationStore {
  /** Marks one session revoked for the access-token lifetime. */
  revokeSid(sid: string, ttlMs: number): Promise<void>;
  /** Marks every session of one user revoked for the access-token lifetime. */
  revokeUser(userId: string, ttlMs: number): Promise<void>;
  /**
   * TRUE when the sid OR the user is revoked. FAILS OPEN: a Redis outage
   * must not take the whole API down (availability first — the outage is
   * logged, and the throttler's Redis errors surface loudly elsewhere).
   */
  isRevoked(sid: string, userId: string): Promise<boolean>;
}

/**
 * The in-process store of bare boots and tests without Redis: same
 * decisions, no sharing (per-replica revocation is exactly what the shared
 * Redis store exists to prevent — this store is therefore for TESTS ONLY;
 * production boot requires GATEWAY_REDIS_URL).
 */
export class InMemoryRevocationStore implements SessionRevocationStore {
  private readonly expiry = new Map<string, number>();

  async revokeSid(sid: string, ttlMs: number): Promise<void> {
    this.expiry.set(revokedSidKey(sid), Date.now() + ttlMs);
  }

  async revokeUser(userId: string, ttlMs: number): Promise<void> {
    this.expiry.set(revokedUserKey(userId), Date.now() + ttlMs);
  }

  async isRevoked(sid: string, userId: string): Promise<boolean> {
    const now = Date.now();
    for (const key of [revokedSidKey(sid), revokedUserKey(userId)]) {
      const expiresAt = this.expiry.get(key);
      if (expiresAt !== undefined) {
        if (expiresAt > now) {
          return true;
        }
        this.expiry.delete(key);
      }
    }
    return false;
  }
}
