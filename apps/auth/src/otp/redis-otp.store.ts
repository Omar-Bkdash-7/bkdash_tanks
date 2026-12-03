import { Redis } from 'ioredis';
import {
  type OtpClaimResult,
  type OtpIssueResult,
  type OtpLogger,
  type OtpRecord,
  type OtpStore,
  type OtpStoreIssueRequest,
} from './otp.store.js';

/**
 * Type declarations for the commands defined in the constructor with
 * `defineCommand` (custom Lua commands are not generated typing friends).
 */
declare module 'ioredis' {
  interface RedisCommander {
    otpIssue(
      recordKey: string,
      cooldownKey: string,
      hmac: string,
      sentAtMs: string,
      ttlMs: string,
      cooldownMs: string,
    ): Promise<[number, number]>;
    otpClaim(recordKey: string, candidateHmac: string, maxAttempts: string): Promise<number[]>;
  }
}

/**
 * Builds the OTP record: refuses when the resend cooldown is still armed
 * (returning the remaining milliseconds), otherwise replaces any previous
 * record and arms the cooldown — both in one atomic script so a resend
 * cannot race a verification into a torn state.
 */
const ISSUE_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  local pttl = redis.call('PTTL', KEYS[2])
  if pttl < 0 then
    -- Defensive: only a manual mutation of the flag can remove its expiry.
    -- Treat it as the full interval instead of blocking forever.
    pttl = tonumber(ARGV[4])
  end
  return {-1, pttl}
end
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'hmac', ARGV[1], 'attempts', 0, 'sentAtMs', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
redis.call('SET', KEYS[2], '1', 'PX', ARGV[4])
return {1, 0}
`;

/**
 * Consumes a verification attempt in one atomic script: absent record →
 * unknown; attempts at/above the cap → locked (before anything else, so an
 * attacker who just reached the cap cannot squeeze one more compare in);
 * wrong digest → bump attempts (the record keeps its original TTL); right
 * digest → delete the record so a concurrent repetition fails as unknown.
 */
const CLAIM_SCRIPT = `
local hmac = redis.call('HGET', KEYS[1], 'hmac')
if not hmac then
  return {0}
end
local attempts = tonumber(redis.call('HGET', KEYS[1], 'attempts') or '0')
local maxAttempts = tonumber(ARGV[2])
if attempts >= maxAttempts then
  return {3, attempts}
end
if hmac ~= ARGV[1] then
  attempts = attempts + 1
  redis.call('HSET', KEYS[1], 'attempts', attempts)
  if attempts >= maxAttempts then
    return {3, attempts}
  end
  return {2, attempts}
end
redis.call('DEL', KEYS[1])
return {1}
`;

export interface RedisOtpStoreOptions {
  /** `redis://` (optionally `rediss://`) URL, e.g. from `AUTH_REDIS_URL`. */
  url: string;
  /** Optional structured logger for connection-level errors only. */
  logger?: OtpLogger;
}

/**
 * Redis-backed {@link OtpStore} implementing the exact key formats of
 * docs/design/04-auth.md: `otp:{purpose}:{sha256(email)}` (a hash with
 * `hmac`, `attempts`, `sentAtMs`) and `otp:cooldown:{sha256(email)}`.
 *
 * Atomicity lives in Lua scripts (ISSUE_SCRIPT/CLAIM_SCRIPT); the plaintext
 * code never crosses this layer — callers pass digests only.
 */
export class RedisOtpStore implements OtpStore {
  private readonly redis: Redis;

  constructor(options: RedisOtpStoreOptions) {
    this.redis = new Redis(options.url, {
      // Bounded retries so a dead Redis surfaces as a thrown error instead
      // of a request that hangs in the offline queue, plus a bounded command
      // timeout for the wait the retry bound does not cover. Verification is
      // the one place where waiting forever is the wrong answer: the handlers
      // turn the error into a failed request (fail-closed), never into an
      // "invalid code" or a success. The limiter store below makes the same
      // choice for the same reason.
      //
      // The offline queue itself stays on: a client that has just booted has
      // not connected yet, and disabling the queue would fail the first
      // request of a healthy process. The bound is time, not a flag.
      maxRetriesPerRequest: 3,
      connectTimeout: 10_000,
      commandTimeout: 5_000,
    });
    this.redis.defineCommand('otpIssue', {
      numberOfKeys: 2,
      lua: ISSUE_SCRIPT,
    });
    this.redis.defineCommand('otpClaim', {
      numberOfKeys: 1,
      lua: CLAIM_SCRIPT,
    });
    // ioredis emits `error` on every connection problem; without a listener
    // Node turns that into an unhandled-error crash.
    this.redis.on('error', (error: Error) => {
      options.logger?.error({ err: error.message }, 'otp.redis.connection_error');
    });
  }

  async issue(request: OtpStoreIssueRequest): Promise<OtpIssueResult> {
    const [code, pttl] = (await this.redis.otpIssue(
      request.keys.record,
      request.keys.cooldown,
      request.entry.hmac,
      String(request.entry.sentAtMs),
      String(request.ttlMs),
      String(request.cooldownMs),
    )) as [number, number];
    if (code === -1) {
      return { status: 'cooldown', retryAfterMs: pttl };
    }
    return { status: 'issued' };
  }

  async load(recordKey: string): Promise<OtpRecord | null> {
    const fields: Record<string, string> = await this.redis.hgetall(recordKey);
    if (!fields['hmac']) {
      // Atomic DEL + single-threaded Redis executions mean a record is never
      // observed half-written: no hmac ⇒ nothing there.
      return null;
    }
    const attempts = Number(fields['attempts']);
    const sentAtMs = Number(fields['sentAtMs']);
    if (!Number.isInteger(attempts) || attempts < 0) {
      throw new TypeError(`corrupt OTP record ${recordKey}: bad attempts`);
    }
    if (!Number.isInteger(sentAtMs)) {
      throw new TypeError(`corrupt OTP record ${recordKey}: bad sentAtMs`);
    }
    return { hmac: fields['hmac'], attempts, sentAtMs };
  }

  async claim(
    recordKey: string,
    candidateHmac: string,
    maxAttempts: number,
  ): Promise<OtpClaimResult> {
    const [code, attempts] = (await this.redis.otpClaim(
      recordKey,
      candidateHmac,
      String(maxAttempts),
    )) as number[];
    if (code === 0) {
      return { status: 'unknown' };
    }
    if (code === 1) {
      return { status: 'claimed' };
    }
    if (code === 2 || code === 3) {
      return { status: 'rejected', attempts, locked: code === 3 };
    }
    throw new Error(`unknown claim outcome code: ${code}`);
  }

  /**
   * Nest lifecycle: closes the Redis connection when the app shuts down.
   * Discovered per-instance, so the hook also works for the factory provider
   * in OtpModule.
   */
  async onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  /** Closes the connection; safe to call more than once. */
  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}
