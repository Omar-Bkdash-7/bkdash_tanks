import { createHash, createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOtpConfig } from '../config/otp.config.js';
import { OtpService, type OtpIssueOutcome } from './otp.service.js';
import type {
  OtpClaimResult,
  OtpIssueResult,
  OtpLogger,
  OtpPurpose,
  OtpRecord,
  OtpStore,
  OtpStoreIssueRequest,
} from './otp.store.js';

const PEPPER = 'unit-test-pepper-0123456789abcdef';
const EMAIL = 'omar@bkdash.local';

const TTL_MS = 300_000;
const COOLDOWN_MS = 60_000;
const MAX_ATTEMPTS = 5;

const hmacOf = (code: string): string =>
  createHmac('sha256', PEPPER).update(code, 'utf8').digest('hex');

const recordKeyOf = (canonical: string): string =>
  `otp:login:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;

/**
 * Mirrors the semantics of the Lua scripts in redis-otp.store.ts so unit
 * tests drive exactly the state machine the Redis integration test later
 * confirms against a real server.
 */
class InMemoryOtpStore implements OtpStore {
  readonly records = new Map<
    string,
    {
      hmac: string;
      attempts: number;
      sentAtMs: number;
      expiresAtMs: number;
    }
  >();
  private readonly cooldowns = new Map<string, number>();

  async issue(request: OtpStoreIssueRequest): Promise<OtpIssueResult> {
    const now = Date.now();
    const retryableUntil = this.cooldowns.get(request.keys.cooldown);
    if (retryableUntil !== undefined && retryableUntil > now) {
      return { status: 'cooldown', retryAfterMs: retryableUntil - now };
    }
    this.cooldowns.set(request.keys.cooldown, now + request.cooldownMs);
    this.records.set(request.keys.record, {
      hmac: request.entry.hmac,
      attempts: 0,
      sentAtMs: request.entry.sentAtMs,
      expiresAtMs: now + request.ttlMs,
    });
    return { status: 'issued' };
  }

  async load(recordKey: string): Promise<OtpRecord | null> {
    const record = this.records.get(recordKey);
    if (record === undefined || record.expiresAtMs <= Date.now()) {
      this.records.delete(recordKey);
      return null;
    }
    return {
      hmac: record.hmac,
      attempts: record.attempts,
      sentAtMs: record.sentAtMs,
    };
  }

  async claim(
    recordKey: string,
    candidateHmac: string,
    maxAttempts: number,
  ): Promise<OtpClaimResult> {
    const record = this.records.get(recordKey);
    if (record === undefined || record.expiresAtMs <= Date.now()) {
      this.records.delete(recordKey);
      return { status: 'unknown' };
    }
    if (record.attempts >= maxAttempts) {
      return { status: 'rejected', attempts: record.attempts, locked: true };
    }
    if (record.hmac !== candidateHmac) {
      record.attempts += 1;
      if (record.attempts >= maxAttempts) {
        return { status: 'rejected', attempts: record.attempts, locked: true };
      }
      return { status: 'rejected', attempts: record.attempts, locked: false };
    }
    this.records.delete(recordKey);
    return { status: 'claimed' };
  }
}

class CapturingLogger implements OtpLogger {
  readonly entries: Array<{
    level: 'debug' | 'info' | 'warn' | 'error';
    obj: object;
    msg?: string;
  }> = [];

  debug(obj: object, msg?: string): void {
    this.entries.push({ level: 'debug', obj, msg });
  }
  info(obj: object, msg?: string): void {
    this.entries.push({ level: 'info', obj, msg });
  }
  warn(obj: object, msg?: string): void {
    this.entries.push({ level: 'warn', obj, msg });
  }
  error(obj: object, msg?: string): void {
    this.entries.push({ level: 'error', obj, msg });
  }
}

/**
 * Delegates to a healthy store and fails exactly one operation: the shape of
 * an outage, where `load` may still answer from a warm connection and the
 * write is what breaks.
 */
class ThrowingStore implements OtpStore {
  constructor(
    private readonly inner: OtpStore,
    private readonly failOn: 'issue' | 'claim',
  ) {}

  async issue(request: OtpStoreIssueRequest): Promise<OtpIssueResult> {
    if (this.failOn === 'issue') throw new Error('redis unavailable');
    return this.inner.issue(request);
  }

  async load(recordKey: string): Promise<OtpRecord | null> {
    return this.inner.load(recordKey);
  }

  async claim(
    recordKey: string,
    candidateHmac: string,
    maxAttempts: number,
  ): Promise<OtpClaimResult> {
    if (this.failOn === 'claim') throw new Error('redis unavailable');
    return this.inner.claim(recordKey, candidateHmac, maxAttempts);
  }
}

describe('OtpService (fake timers + in-memory store)', () => {
  let store: InMemoryOtpStore;
  let logs: CapturingLogger;
  let service: OtpService;
  let issuedCodes: string[];

  const issue = async (
    email: string = EMAIL,
    purpose: OtpPurpose = 'login',
  ): Promise<Extract<OtpIssueOutcome, { status: 'issued' }>> => {
    const outcome = await service.issue(purpose, email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown in test');
    issuedCodes.push(outcome.code);
    return outcome;
  };

  const verify = (email: string, code: string, purpose: OtpPurpose = 'login') =>
    service.verify(purpose, email, code);

  beforeEach(() => {
    vi.useFakeTimers();
    store = new InMemoryOtpStore();
    logs = new CapturingLogger();
    service = new OtpService({
      config: loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER }),
      store,
      logger: logs,
    });
    issuedCodes = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('issues zero-padded six-digit codes with expiry at TTL distance', async () => {
    for (let index = 0; index < 40; index += 1) {
      const outcome = await issue();
      expect(outcome.code).toMatch(/^\d{6}$/);
      expect(outcome.expiresAtMs - Date.now()).toBe(TTL_MS);
      // Jump past the resend interval so the next issue is never cooled down.
      vi.advanceTimersByTime(COOLDOWN_MS + 1);
    }
    expect(issuedCodes.length).toBe(40);
    expect(new Set(issuedCodes).size).toBeGreaterThan(30);
  });

  it('canonicalizes the email before hashing', async () => {
    const { code } = await issue('  Omar@Bkdash.LOCAL  ');
    expect(store.records.has(recordKeyOf('omar@bkdash.local'))).toBe(true);
    expect(store.records.has(recordKeyOf('Omar@Bkdash.LOCAL'))).toBe(false);
    await expect(verify('Omar@Bkdash.LOCAL', code)).resolves.toEqual({
      status: 'ok',
    });
  });

  it('rejects unknown purposes from JS callers', async () => {
    // The union only guards TypeScript; runtime input must still fail loud.
    await expect(service.issue('reset' as OtpPurpose, EMAIL)).rejects.toThrow('purpose');
    await expect(service.verify('reset' as OtpPurpose, EMAIL, '123456')).rejects.toThrow('purpose');
  });

  it('reports never-issued identities as not_found', async () => {
    await expect(verify('stranger@bkdash.local', '123456')).resolves.toEqual({
      status: 'not_found',
    });
  });

  it('keeps identities, codes and attempts independent', async () => {
    const principal = await issue();
    const other = await issue('other@bkdash.local');
    await expect(verify('other@bkdash.local', '000000')).resolves.toEqual({
      status: 'invalid',
      attemptsLeft: 4,
    });
    // A wrong attempt on the other identity leaves the principal untouched.
    await expect(verify(EMAIL, principal.code)).resolves.toEqual({
      status: 'ok',
    });
    // …and did not kill the correct second code either (3 tries worth left).
    await expect(verify('other@bkdash.local', other.code)).resolves.toEqual({
      status: 'ok',
    });
  });

  it('accepts a code until the TTL, never afterwards', async () => {
    const { code } = await issue();
    vi.advanceTimersByTime(TTL_MS - 1);
    await expect(verify(EMAIL, code)).resolves.toEqual({ status: 'ok' });

    const second = await issue('other@bkdash.local');
    vi.advanceTimersByTime(TTL_MS + 1);
    await expect(verify('other@bkdash.local', second.code)).resolves.toEqual({
      status: 'not_found',
    });
  });

  it('locks the identity after MAX_ATTEMPTS wrong guesses', async () => {
    const { code } = await issue();
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      await expect(verify(EMAIL, '000000')).resolves.toEqual({
        status: 'invalid',
        attemptsLeft: MAX_ATTEMPTS - attempt,
      });
    }
    // The fifth wrong guess exhausts the budget: locked right away.
    await expect(verify(EMAIL, '000000')).resolves.toEqual({ status: 'locked' });
    // No path back to success, not even with the true code.
    await expect(verify(EMAIL, code)).resolves.toEqual({ status: 'locked' });
  });

  it('accepts the correct code exactly once', async () => {
    const { code } = await issue();
    await expect(verify(EMAIL, code)).resolves.toEqual({ status: 'ok' });
    await expect(verify(EMAIL, code)).resolves.toEqual({ status: 'not_found' });
  });

  it('tolerates stray whitespace around the code', async () => {
    const { code } = await issue();
    await expect(verify(EMAIL, `  ${code} \n`)).resolves.toEqual({
      status: 'ok',
    });
  });

  it('honours the resend interval and replaces on resend', async () => {
    const first = await issue();
    await expect(service.issue('login', EMAIL)).resolves.toEqual({
      status: 'cooldown',
      retryAfterMs: COOLDOWN_MS,
    });
    vi.advanceTimersByTime(COOLDOWN_MS);
    const resent = await issue();
    // Resend replaced the record wholesale: the stale code is a plain wrong
    // guess now, the fresh one verifies.
    await expect(verify(EMAIL, first.code)).resolves.toEqual({
      status: 'invalid',
      attemptsLeft: 4,
    });
    await expect(verify(EMAIL, resent.code)).resolves.toEqual({ status: 'ok' });
  });

  it('stores only the HMAC digest, not the plaintext code', async () => {
    const { code } = await issue();
    const record = store.records.get(recordKeyOf(EMAIL))!;
    expect(record.hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(record.hmac).not.toBe(code);
    expect(Object.keys(record)).not.toContain('code');
  });

  it('never logs the code, its digest or the email', async () => {
    await issue();
    await verify(EMAIL, '000000');
    await verify(EMAIL, issuedCodes[0]);
    const serialized = logs.entries.map((entry) => JSON.stringify(entry)).join('\n');
    expect(serialized).not.toContain(issuedCodes[0]);
    expect(serialized).not.toContain(hmacOf(issuedCodes[0]));
    expect(serialized).not.toContain(EMAIL);
    expect(serialized).not.toContain(recordKeyOf(EMAIL));
    // And the outcomes actually got logged with stable, greppable names.
    const msgs = logs.entries.map((entry) => entry.msg);
    expect(msgs).toContain('otp.issued');
    expect(msgs).toContain('otp.verify.invalid');
    expect(msgs).toContain('otp.verify.ok');
  });

  it('fails closed when the store refuses to record a code', async () => {
    const broken = new ThrowingStore(store, 'issue');
    const failing = new OtpService({
      config: loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER }),
      store: broken,
    });

    await expect(failing.issue('login', EMAIL)).rejects.toThrow('redis unavailable');
    // Nothing was recorded, and no code was handed to the caller to deliver.
    expect(store.records.size).toBe(0);
  });

  it('fails closed when the store cannot claim: never ok, never invalid', async () => {
    const outcome = await issue();
    const broken = new ThrowingStore(store, 'claim');
    const failing = new OtpService({
      config: loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER }),
      store: broken,
    });

    // A storage failure must not be dressed as a wrong code (the user would
    // retype) or as success (the session would be granted): it throws, and
    // the RPC layer answers the request with an error.
    await expect(failing.verify('login', EMAIL, outcome.code)).rejects.toThrow('redis unavailable');
  });

  it('fails loud when constructed with a weak pepper', () => {
    expect(
      () =>
        new OtpService({
          config: {
            pepper: 'short',
            codeTtlSeconds: 300,
            resendIntervalSeconds: 60,
            maxAttempts: 5,
            codeLength: 6,
          },
          store: new InMemoryOtpStore(),
        }),
    ).toThrow('pepper');
  });
});
