import { createHash } from 'node:crypto';

/**
 * Storage boundary for OTP records (docs/tasks/m1.md M1.2,
 * docs/design/04-auth.md "Redis keys"): `OtpService` only ever talks to this
 * interface, so unit tests run against an in-memory fake and the Redis
 * implementation owns the exact key formats and atomicity (Lua scripts).
 */

/**
 * What an OTP can be for. A closed set on purpose: every new purpose
 * (e.g. password reset) is an explicit, reviewed decision.
 */
export const OTP_PURPOSES = ['login'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/**
 * Fails loud when a caller constructs a purpose outside the closed set (only
 * possible from JavaScript, where the union types do not apply).
 */
export function assertOtpPurpose(value: string): void {
  if (!OTP_PURPOSES.includes(value as OtpPurpose)) {
    throw new Error(
      `unknown OTP purpose: known purposes are ${OTP_PURPOSES.join(', ')}`,
    );
  }
}

/**
 * `sha256` of the canonical identity string, hex — the design fixes the key
 * format to `otp:{purpose}:{sha256(email)}`, so the hash must be exactly
 * this (no salt; the input is already normalized before hashing).
 */
export function identityHash(canonicalIdentity: string): string {
  return createHash('sha256').update(canonicalIdentity, 'utf8').digest('hex');
}

export interface OtpKeys {
  /** `otp:{purpose}:{identityHash}` — the verifiable record. */
  readonly record: string;
  /**
   * `otp:cooldown:{identityHash}` — resend-block flag. Shared by every
   * purpose of the same identity, per the design's key table.
   */
  readonly cooldown: string;
}

export function buildOtpKeys(purpose: OtpPurpose, hash: string): OtpKeys {
  return {
    record: `otp:${purpose}:${hash}`,
    cooldown: `otp:cooldown:${hash}`,
  };
}

/** Minimal structural logger (pino object-first signatures). */
export interface OtpLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface OtpStoreIssueRequest {
  keys: OtpKeys;
  entry: {
    /** HMAC-SHA256 hex of the code. The plaintext code must never reach a store. */
    hmac: string;
    /** Sent time of the code, unix epoch milliseconds ("sent time" in the design). */
    sentAtMs: number;
  };
  /** How long the record (the code) stays verifiable. */
  ttlMs: number;
  /** How long the resend-block flag stays armed. */
  cooldownMs: number;
}

export type OtpIssueResult =
  | { status: 'issued' }
  | { status: 'cooldown'; retryAfterMs: number };

export interface OtpRecord {
  readonly hmac: string;
  readonly attempts: number;
  readonly sentAtMs: number;
}

/**
 * Atomic decision-and-consume: rechecks the candidate digest inside the
 * store, deletes the record on success and bumps the attempt counter
 * otherwise. The design's "a correct code works once only" property depends
 * on this being one atomic operation, never load-mutate-write.
 */
export type OtpClaimResult =
  | { status: 'claimed' }
  /** Record absent — never issued, expired or already consumed. */
  | { status: 'unknown' }
  | { status: 'rejected'; attempts: number; locked: boolean };

export interface OtpStore {
  issue(request: OtpStoreIssueRequest): Promise<OtpIssueResult>;
  load(recordKey: string): Promise<OtpRecord | null>;
  claim(
    recordKey: string,
    candidateHmac: string,
    maxAttempts: number,
  ): Promise<OtpClaimResult>;
}
