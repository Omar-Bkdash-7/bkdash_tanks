import { createHash, createHmac } from 'node:crypto';
import { Redis } from 'ioredis';
import { startRedis, type StartedRedis } from '@bkdash/testing';
import { normalizeEmail } from '../src/contact/normalize.js';
import { loadOtpConfig } from '../src/config/otp.config.js';
import { OtpService } from '../src/otp/otp.service.js';
import { RedisOtpStore } from '../src/otp/redis-otp.store.js';

/**
 * M1.2 verification on real Redis (docs/tasks/m1.md): the designed key
 * formats (`otp:login:{sha256(email)}` / `otp:cooldown:{...}`), the
 * HMAC-not-plaintext storage, TTL expiry, the resend cooldown, the attempt
 * lock-out and the once-only claim under concurrency.
 *
 * Runs against an ephemeral container with a password, so URL auth through
 * ioredis is exercised as well. TTLs are tiny (seconds) to keep the suite
 * fast; the policy numbers themselves are covered by the unit spec.
 */

const PEPPER = 'int-test-pepper-0123456789-abcdef';
const TTL_SECONDS = 2;
const RESEND_SECONDS = 1;
const MAX_ATTEMPTS = 3;

/** Numbers from the Ofcom/ITU fictional ranges + the compose seed user. */
const EMAILS = {
  storage: 'hadir@bkdash.example',
  claim: 'claim@bkdash.example',
  cooldown: 'cooldown@bkdash.example',
  expiry: 'expiry@bkdash.example',
  resend: 'resend@bkdash.example',
  lockout: 'lockout@bkdash.example',
  once: 'once@bkdash.example',
  dead: 'dead@bkdash.example',
} as const;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('OtpService + RedisOtpStore (integration)', () => {
  let startedRedis: StartedRedis;
  let store: RedisOtpStore;
  let service: OtpService;
  /** Independent second client used only to observe storage directly. */
  let observer: Redis;

  const sha256Hex = (value: string): string =>
    createHash('sha256').update(value, 'utf8').digest('hex');
  const recordKey = (email: string): string => `otp:login:${sha256Hex(normalizeEmail(email))}`;
  const cooldownKey = (email: string): string => `otp:cooldown:${sha256Hex(normalizeEmail(email))}`;
  const hmacOf = (code: string): string =>
    createHmac('sha256', PEPPER).update(code, 'utf8').digest('hex');

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'otp-int-password' });
    store = new RedisOtpStore({ url: startedRedis.url });
    service = new OtpService({
      config: loadOtpConfig({
        AUTH_OTP_PEPPER: PEPPER,
        AUTH_OTP_CODE_TTL_SECONDS: String(TTL_SECONDS),
        AUTH_OTP_RESEND_INTERVAL_SECONDS: String(RESEND_SECONDS),
        AUTH_OTP_MAX_ATTEMPTS: String(MAX_ATTEMPTS),
      }),
      store,
    });
    observer = new Redis(startedRedis.url);
  });

  afterAll(async () => {
    await observer.quit();
    await store.close();
    await startedRedis.stop();
  });

  it('stores the HMAC in the designed keys, never the plaintext', async () => {
    const email = EMAILS.storage;
    const outcome = await service.issue('login', email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown');
    const record = recordKey(email);

    expect(record).toMatch(/^otp:login:[0-9a-f]{64}$/);
    expect(await observer.exists(record)).toBe(1);

    const fields = await observer.hgetall(record);
    expect(Object.keys(fields).sort()).toEqual(['attempts', 'hmac', 'sentAtMs'].sort());
    // The stored digest is the HMAC of exactly this code — and it is not the
    // code itself, so a leaked dump reveals nothing.
    expect(fields['hmac']).toBe(hmacOf(outcome.code));
    expect(fields['hmac']).not.toContain(outcome.code);
    expect(Object.values(fields).join('|')).not.toContain(outcome.code);
    expect(fields['attempts']).toBe('0');

    const sentAtMs = Number(fields['sentAtMs']);
    expect(Number.isInteger(sentAtMs)).toBe(true);
    expect(Math.abs(Date.now() - sentAtMs)).toBeLessThan(5_000);
  });

  it('verifies a correct code and removes the record atomically', async () => {
    const email = EMAILS.claim;
    const outcome = await service.issue('login', email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown');
    await expect(service.verify('login', email, outcome.code)).resolves.toEqual({
      status: 'ok',
    });
    expect(await observer.exists(recordKey(email))).toBe(0);
    // Second verification of the same correct code: gone is gone.
    await expect(service.verify('login', email, outcome.code)).resolves.toEqual({
      status: 'not_found',
    });
  });

  it('arms the cooldown for the resend interval only', async () => {
    const email = EMAILS.cooldown;
    await service.issue('login', email);
    expect(await observer.exists(cooldownKey(email))).toBe(1);
    const recordPttl = await observer.pttl(recordKey(email));
    const cooldownPttl = await observer.pttl(cooldownKey(email));
    expect(recordPttl).toBeGreaterThan(0);
    expect(recordPttl).toBeLessThanOrEqual(TTL_SECONDS * 1_000);
    expect(cooldownPttl).toBeGreaterThan(0);
    expect(cooldownPttl).toBeLessThanOrEqual(RESEND_SECONDS * 1_000);
    // The flag decays without trace — it holds no policy payload.
    expect(await observer.get(cooldownKey(email))).toBe('1');
    await sleep(RESEND_SECONDS * 1_000 + 100);
    expect(await observer.exists(cooldownKey(email))).toBe(0);
  });

  it('blocks re-issuing inside the interval, replaces after it', async () => {
    const email = EMAILS.resend;
    const first = await service.issue('login', email);
    if (first.status !== 'issued') throw new Error('unexpected cooldown');

    // Inside the interval: cooldown, and the current code is untouched.
    const blocked = await service.issue('login', email);
    expect(blocked.status).toBe('cooldown');
    if (blocked.status !== 'cooldown') throw new Error('unexpected outcome');
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(RESEND_SECONDS * 1_000);
    await expect(service.verify('login', email, first.code)).resolves.toEqual({
      status: 'ok',
    });

    // After the interval: a fresh record exchanges the old code for a new one…
    await sleep(RESEND_SECONDS * 1_000 + 100);
    const resent = await service.issue('login', email);
    if (resent.status !== 'issued') throw new Error('unexpected cooldown');
    const digest = await observer.hget(recordKey(email), 'hmac');
    expect(digest).toBe(hmacOf(resent.code));
    // …so the stale code is just a wrong guess against the new record.
    await expect(service.verify('login', email, first.code)).resolves.toEqual({
      status: 'invalid',
      attemptsLeft: MAX_ATTEMPTS - 1,
    });
    await expect(service.verify('login', email, resent.code)).resolves.toEqual({
      status: 'ok',
    });
  });

  it('expires codes at the configured TTL without any verification', async () => {
    const email = EMAILS.expiry;
    const outcome = await service.issue('login', email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown');
    expect(await observer.exists(recordKey(email))).toBe(1);
    await sleep(TTL_SECONDS * 1_000 + 300);
    // Redis removed the record on its own; the service agrees with nothing.
    expect(await observer.exists(recordKey(email))).toBe(0);
    await expect(service.verify('login', email, outcome.code)).resolves.toEqual({
      status: 'not_found',
    });
  });

  it('locks the identity after MAX_ATTEMPTS wrong codes', async () => {
    const email = EMAILS.lockout;
    const outcome = await service.issue('login', email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown');
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      await expect(service.verify('login', email, '000000')).resolves.toEqual({
        status: 'invalid',
        attemptsLeft: MAX_ATTEMPTS - attempt,
      });
    }
    await expect(service.verify('login', email, '000000')).resolves.toEqual({
      status: 'locked',
    });
    // The record survives the lock until its TTL runs out — no retry path.
    expect(await observer.hget(recordKey(email), 'attempts')).toBe(String(MAX_ATTEMPTS));
    // Even the true code is rejected while locked.
    await expect(service.verify('login', email, outcome.code)).resolves.toEqual({
      status: 'locked',
    });
  });

  it('fails closed when the connection is gone: no issue, no verdict', async () => {
    const email = EMAILS.dead;
    const dead = new RedisOtpStore({ url: startedRedis.url });
    await dead.close();
    const failing = new OtpService({
      config: loadOtpConfig({
        AUTH_OTP_PEPPER: PEPPER,
        AUTH_OTP_CODE_TTL_SECONDS: String(TTL_SECONDS),
        AUTH_OTP_RESEND_INTERVAL_SECONDS: String(RESEND_SECONDS),
        AUTH_OTP_MAX_ATTEMPTS: String(MAX_ATTEMPTS),
      }),
      store: dead,
    });

    // The command timeout and retry bound are what make this bounded: the
    // write does not wait forever for a reconnect. Verification must throw,
    // never answer "invalid" (the user would retype) or "ok" (the session
    // would be granted) while storage is unreachable.
    await expect(failing.issue('login', email)).rejects.toThrow();
    await expect(failing.verify('login', email, '000000')).rejects.toThrow();
    expect(await observer.exists(recordKey(email))).toBe(0);
  });

  it('claims a correct code exactly once, even under concurrency', async () => {
    const email = EMAILS.once;
    const outcome = await service.issue('login', email);
    if (outcome.status !== 'issued') throw new Error('unexpected cooldown');
    const [first, second] = await Promise.all([
      service.verify('login', email, outcome.code),
      service.verify('login', email, outcome.code),
    ]);
    const statuses = [first, second].map((result) => result.status).sort();
    expect(statuses).toEqual(['not_found', 'ok']);
    expect(await observer.exists(recordKey(email))).toBe(0);
  });
});
