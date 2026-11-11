import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { normalizeEmail } from '../contact/normalize.js';
import type { OtpConfig } from '../config/otp.config.js';
import {
  assertOtpPurpose,
  buildOtpKeys,
  identityHash,
  type OtpLogger,
  type OtpPurpose,
  type OtpStore,
} from './otp.store.js';

export interface OtpServiceOptions {
  config: OtpConfig;
  store: OtpStore;
  /** Optional structured logger; the service never logs codes or addresses. */
  logger?: OtpLogger;
}

/** Everything the request flow (M1.4) needs to deliver the code. */
export type OtpIssueOutcome =
  | {
      status: 'issued';
      /** The plaintext code — the only place it is ever exposed. */
      code: string;
      /** Verifiable until this epoch milliseconds. */
      expiresAtMs: number;
    }
  | { status: 'cooldown'; retryAfterMs: number };

export type OtpVerifyOutcome =
  | { status: 'ok' }
  /** Wrong code, attempts remain. */
  | { status: 'invalid'; attemptsLeft: number }
  /** The code is dead after the configured attempt count. */
  | { status: 'locked' }
  /** Never issued, expired or already consumed. */
  | { status: 'not_found' };

/**
 * Email-OTP issuing and verification on top of {@link OtpStore}
 * (docs/tasks/m1.md M1.2; docs/design/04-auth.md OTP rules 1–2).
 *
 * Security properties:
 * - codes are `codeLength` digits from `crypto.randomInt` (CSPRNG), stored
 *   only as HMAC-SHA256 of the server pepper;
 * - verification compares digests with `crypto.timingSafeEqual` in this
 *   process (constant time); the store decision remains atomic with the
 *   attempt bump and the delete-after-success;
 * - emails are canonicalized before hashing, so any casing still lands on
 *   the same key;
 * - logging carries purpose, outcome and counters — never the code, digests
 *   or email addresses (the pino layer also strips `otp`/`hash` keys).
 */
export class OtpService {
  private readonly config: OtpConfig;
  private readonly store: OtpStore;
  private readonly logger?: OtpLogger;
  /** Max of `10 ** codeLength`, computed once for `randomInt`. */
  private readonly codeUpperBound: number;

  constructor(options: OtpServiceOptions) {
    // The config loader validates this, but fail loud again for
    // programmatically constructed instances (short peppers kill the secret).
    if (options.config.pepper.length < 16) {
      throw new Error(
        'OtpService requires a server pepper of at least 16 characters',
      );
    }
    this.config = options.config;
    this.store = options.store;
    this.logger = options.logger;
    this.codeUpperBound = 10 ** this.config.codeLength;
  }

  /**
   * Generates a code, stores it HMAC-protected and arms the resend cooldown.
   * Inside the cooldown the store refuses and reports how long is left;
   * REPLACEing an expired-but-not-yet-cleaned record is the normal resend
   * path and needs no special casing.
   */
  async issue(purpose: OtpPurpose, email: string): Promise<OtpIssueOutcome> {
    assertOtpPurpose(purpose);
    const canonical = normalizeEmail(email);
    const keys = buildOtpKeys(purpose, identityHash(canonical));
    const code = this.generateCode();
    const hmac = this.hmacOf(code);

    const result = await this.store.issue({
      keys,
      entry: { hmac, sentAtMs: Date.now() },
      ttlMs: this.secondsToMs(this.config.codeTtlSeconds),
      cooldownMs: this.secondsToMs(this.config.resendIntervalSeconds),
    });

    if (result.status === 'cooldown') {
      this.logger?.debug(
        { purpose, retryAfterMs: result.retryAfterMs },
        'otp.issue.cooldown',
      );
      return { status: 'cooldown', retryAfterMs: result.retryAfterMs };
    }
    const expiresAtMs = Date.now() + this.secondsToMs(this.config.codeTtlSeconds);
    this.logger?.info(
      { purpose, ttlMs: this.secondsToMs(this.config.codeTtlSeconds) },
      'otp.issued',
    );
    return { status: 'issued', code, expiresAtMs };
  }

  /**
   * Verifies a code against the current record. The verdict comes from the
   * atomic claim (the store is authoritative around races); the in-process
   * constant-time comparison decides the expected branch beforehand and
   * doubles as an invariant check against store-level anomalies.
   */
  async verify(
    purpose: OtpPurpose,
    email: string,
    code: string,
  ): Promise<OtpVerifyOutcome> {
    assertOtpPurpose(purpose);
    if (typeof code !== 'string') {
      throw new TypeError('code must be a string');
    }
    // User-entered codes routinely carry stray whitespace; trimming changes
    // nothing about security (' 123 456' stays invalid).
    const trimmedCode = code.trim();
    const canonical = normalizeEmail(email);
    const keys = buildOtpKeys(purpose, identityHash(canonical));

    const record = await this.store.load(keys.record);
    if (record === null) {
      this.logger?.debug({ purpose }, 'otp.verify.not_found');
      return { status: 'not_found' };
    }
    const candidateHmac = this.hmacOf(trimmedCode);
    const matched = digestsMatch(candidateHmac, record.hmac);

    const claim = await this.store.claim(
      keys.record,
      candidateHmac,
      this.config.maxAttempts,
    );

    switch (claim.status) {
      case 'claimed': {
        if (!matched) {
          // Claim verdict and pre-check disagree — only possible when the
          // record was replaced between load and claim. The claim compared
          // against the *current* record, so it is correct; surface it.
          this.logger?.warn({ purpose }, 'otp.verify.divergence');
        }
        this.logger?.info({ purpose, attempts: record.attempts }, 'otp.verify.ok');
        return { status: 'ok' };
      }
      case 'unknown': {
        this.logger?.debug({ purpose }, 'otp.verify.not_found');
        return { status: 'not_found' };
      }
      case 'rejected': {
        if (claim.locked) {
          this.logger?.warn(
            { purpose, attempts: claim.attempts, maxAttempts: this.config.maxAttempts },
            'otp.verify.locked',
          );
          return { status: 'locked' };
        }
        this.logger?.info(
          {
            purpose,
            attempts: claim.attempts,
            maxAttempts: this.config.maxAttempts,
          },
          'otp.verify.invalid',
        );
        return {
          status: 'invalid',
          attemptsLeft: this.config.maxAttempts - claim.attempts,
        };
      }
    }
  }

  /** Digest comparison with the pepper — hidden from the outside world. */
  private hmacOf(code: string): string {
    return createHmac('sha256', this.config.pepper)
      .update(code, 'utf8')
      .digest('hex');
  }

  private generateCode(): string {
    return String(randomInt(0, this.codeUpperBound)).padStart(
      this.config.codeLength,
      '0',
    );
  }

  private secondsToMs(seconds: number): number {
    return seconds * 1_000;
  }
}

function digestsMatch(candidate: string, stored: string): boolean {
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(stored, 'hex');
  // Equal-length guard keeps timingSafeEqual from throwing; a stored digest
  // with a different length is store corruption, reported as a mismatch.
  return a.length === b.length && timingSafeEqual(a, b);
}
