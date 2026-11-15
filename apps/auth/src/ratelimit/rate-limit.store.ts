/**
 * Storage boundary of auth's per-identity rate limiting (docs/tasks/m1.md
 * M1.8: "an extra limit per email and phone inside auth"; docs/design/
 * 04-auth.md Redis keys — `rl:{scope}:{key}`): the RPC handlers only ever
 * talk to this interface, so unit tests run against an in-memory fake and
 * the Redis implementation owns the exact keys and atomicity (Lua).
 *
 * Unlike the gateway throttler (which counts every request), auth's limiter
 * is a targeted damper on the two abuse-prone flows: OTP sends are priced
 * per EMAIL and registration per EMAIL and per PHONE — a flood with one
 * identity cannot drain the notification pipeline or the users table.
 */

export interface RateLimitVerdict {
  /** FALSE when the identity spent its window budget. */
  readonly allowed: boolean;
  /** Hits so far in the current window (for logs and tests). */
  readonly totalHits: number;
  /** Milliseconds until the window rolls over (0 when allowed). */
  readonly retryAfterMs: number;
}

export interface AuthRateLimitStore {
  /**
   * Counts one request of `scope` for `identity` and rules on it.
   * `identity` arrives canonical (email → sha256 hex via the OTP store's
   * `identityHash`, phone → E.164).
   */
  hit(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitVerdict>;
}

/**
 * `rl:{scope}:{key}` — the design-verbatim key of the rate-limit counters
 * (docs/design/04-auth.md Redis keys). Scopes: `otp-email`,
 * `register-email`, `register-phone`.
 */
export function rateLimitKey(scope: string, identity: string): string {
  return `rl:${scope}:${identity}`;
}

/**
 * The in-process store of bare boots and tests without Redis: same
 * decisions, no sharing. Per-instance counting is exactly what the shared
 * Redis store exists to prevent — production boot wires the Redis one.
 */
export class InMemoryRateLimitStore implements AuthRateLimitStore {
  /** key → [count, window ends at epoch ms]. */
  private readonly windows = new Map<string, [number, number]>();

  async hit(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitVerdict> {
    const key = rateLimitKey(scope, identity);
    const now = Date.now();
    const current = this.windows.get(key);

    let count = 1;
    let endsAt = now + windowMs;
    if (current !== undefined && current[1] > now) {
      count = current[0] + 1;
      endsAt = current[1];
    }
    this.windows.set(key, [count, endsAt]);

    const allowed = count <= limit;
    return Object.freeze({
      allowed,
      totalHits: count,
      retryAfterMs: allowed ? 0 : endsAt - now,
    });
  }
}
