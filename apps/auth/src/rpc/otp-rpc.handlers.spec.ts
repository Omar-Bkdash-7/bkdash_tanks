import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import { AUTH_OTP_REQUEST_RPC, AUTH_OTP_VERIFY_RPC } from '@bkdash/contracts';
import { ALL_PERMISSIONS } from '@bkdash/common';
import { OtpRpcHandlers, type OtpCommandPublisher } from './otp-rpc.handlers.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { OtpService } from '../otp/otp.service.js';
import type { TokenService } from '../token/token.service.js';
import type { OtpConfig } from '../config/otp.config.js';
import type { AuthRateLimitConfig } from '../config/rate-limit.config.js';
import type {
  AuthRateLimitStore,
  RateLimitVerdict,
} from '../ratelimit/rate-limit.store.js';
import type { SessionService } from '../session/session.service.js';

interface UserRow {
  id: string;
  email: string;
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED';
  locale: 'ar' | 'en';
  emailVerifiedAt: Date | null;
}

interface EventRow {
  userId: string | null;
  email: string | null;
  type: string;
  ip: string | null;
  userAgent: string | null;
  metadata: unknown;
}

interface FakeDb {
  users: Map<string, UserRow>;
  permissions: Map<string, string[]>;
  events: EventRow[];
  refreshTokens: Array<Record<string, unknown>>;
}

function makePrisma(db: FakeDb): PrismaService {
  const prisma = {
    user: {
      findUnique: async (args: { where: { email: string } }) =>
        db.users.get(args.where.email) ?? null,
      update: async (args: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        for (const user of db.users.values()) {
          if (user.id === args.where.id) {
            Object.assign(user, args.data);
            return user;
          }
        }
        throw new Error('user not found');
      },
    },
    authEvent: {
      create: async (args: { data: EventRow }) => {
        db.events.push(args.data);
        return args.data;
      },
    },
    userPermission: {
      findMany: async (args: { where: { userId: string } }) =>
        (db.permissions.get(args.where.userId) ?? []).map((permission) => ({
          permission,
        })),
    },
    refreshToken: {
      create: async (args: { data: Record<string, unknown> }) => {
        db.refreshTokens.push(args.data);
        return args.data;
      },
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: async (arg: unknown) => {
      // Both forms: the M1.4 array form and the M1.5 interactive form (the
      // interactive callback receives the fake itself as the tx client).
      if (Array.isArray(arg)) {
        for (const operation of arg) {
          await operation;
        }
        return undefined;
      }
      return await (arg as (tx: unknown) => Promise<unknown>)(prisma);
    },
  };
  return prisma as unknown as PrismaService;
}

function makeOtp(
  issue: OtpService['issue'],
  verify: OtpService['verify'],
): OtpService {
  return { issue, verify } as unknown as OtpService;
}

function makeTokens(): TokenService & {
  sign: ReturnType<typeof vi.fn>;
  signRefreshToken: ReturnType<typeof vi.fn>;
} {
  const tokens = {
    sign: vi.fn().mockResolvedValue({
      accessToken: 'signed.jwt.token',
      expiresInSeconds: 900,
    }),
    signRefreshToken: vi.fn().mockResolvedValue('refresh.jwt.token'),
  };
  return tokens as unknown as TokenService & {
    sign: ReturnType<typeof vi.fn>;
    signRefreshToken: ReturnType<typeof vi.fn>;
  };
}

function makeSessions(): SessionService & {
  startSession: ReturnType<typeof vi.fn>;
} {
  const sessions = {
    // Mirrors the real startSession: writes the refresh row INSIDE the tx.
    startSession: vi.fn(
      async (tx: { refreshToken: { create: (args: unknown) => Promise<unknown> } }, input: { userId: string }) => {
        await tx.refreshToken.create({
          data: { id: 'row-1', userId: input.userId, familyId: 'fam-1' },
        });
        return { refreshToken: 'refresh.jwt.token', familyId: 'fam-1' };
      },
    ),
  };
  return sessions as unknown as SessionService & {
    startSession: ReturnType<typeof vi.fn>;
  };
}

function makeLogger(): Logger & { lines: Array<{ obj: object; msg: string }> } {
  const lines: Array<{ obj: object; msg: string }> = [];
  const push =
    () =>
    (obj: object, msg?: string): unknown => {
      lines.push({ obj, msg: msg ?? '' });
      return obj;
    };
  return {
    lines,
    debug: push(),
    info: push(),
    warn: push(),
    error: push(),
  } as unknown as Logger & { lines: Array<{ obj: object; msg: string }> };
}

const otpConfig: OtpConfig = {
  pepper: 'x'.repeat(32),
  codeTtlSeconds: 300,
  resendIntervalSeconds: 60,
  maxAttempts: 5,
  codeLength: 6,
};

function makeHandlers(input: {
  db: FakeDb;
  issue?: OtpService['issue'];
  verify?: OtpService['verify'];
  publish?: OtpCommandPublisher;
  logger?: Logger;
  /** M1.8: the per-identity store + validated limits (tests of the damper). */
  rateLimit?: AuthRateLimitStore;
  rateLimitConfig?: AuthRateLimitConfig;
}): {
  handlers: OtpRpcHandlers;
  publish: OtpCommandPublisher;
  tokens: ReturnType<typeof makeTokens>;
  sessions: ReturnType<typeof makeSessions>;
} {
  const publish: OtpCommandPublisher =
    input.publish ?? (vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher);
  const tokens = makeTokens();
  const sessions = makeSessions();
  const handlers = new OtpRpcHandlers({
    prisma: makePrisma(input.db),
    otp: makeOtp(
      input.issue ?? (async () => ({ status: 'issued', code: '483920', expiresAtMs: Date.now() + 300_000 })),
      input.verify ?? (async () => ({ status: 'ok' })),
    ),
    otpConfig,
    tokens,
    sessions,
    publishOtp: publish,
    ...(input.rateLimit ? { rateLimit: input.rateLimit } : {}),
    ...(input.rateLimitConfig
      ? { rateLimitConfig: input.rateLimitConfig }
      : {}),
    ...(input.logger ? { logger: input.logger } : {}),
  });
  return { handlers, publish, tokens, sessions };
}

/** A scripted store: every hit rules by the given verdicts in order. */
function scriptedRateLimit(
  verdicts: RateLimitVerdict[],
): AuthRateLimitStore & {
  hits: Array<{ scope: string; identity: string; limit: number; windowMs: number }>;
} {
  let call = 0;
  const hits: Array<{
    scope: string;
    identity: string;
    limit: number;
    windowMs: number;
  }> = [];
  return {
    hits,
    hit: async (scope, identity, limit, windowMs) => {
      hits.push({ scope, identity, limit, windowMs });
      return verdicts[Math.min(call++, verdicts.length - 1)]!;
    },
  };
}

const RATE_LIMIT_CONFIG: AuthRateLimitConfig = {
  otpEmailLimit: 5,
  registerLimit: 5,
  windowSeconds: 900,
};

function adminDb(): FakeDb {
  return {
    users: new Map([
      [
        'admin@bkdash.local',
        {
          id: '018f0000-0000-7cc2-9d3e-000000000001',
          email: 'admin@bkdash.local',
          role: 'ADMIN',
          status: 'ACTIVE',
          locale: 'ar',
          emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    ]),
    permissions: new Map(),
    events: [],
    refreshTokens: [],
  };
}

describe('OtpRpcHandlers — auth.otp.request', () => {
  let db: FakeDb;

  beforeEach(() => {
    db = adminDb();
  });

  it('issues, publishes the ephemeral command and audits for an existing account', async () => {
    const publish = vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher;
    const { handlers } = makeHandlers({ db, publish });
    const response = await handlers.handleRequest({ email: 'Admin@BKDash.local' });

    expect(response).toEqual({ ok: true });
    // The lookup and the send use the canonical address.
    expect(db.users.has('admin@bkdash.local')).toBe(true);
    const command = vi.mocked(publish as never as { mock: { calls: unknown[][] } })
      .mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(command?.['code']).toBe('483920');
    expect(command?.['toAddress']).toBe('admin@bkdash.local');
    expect(command?.['locale']).toBe('ar');
    expect(command?.['ttlSeconds']).toBe(300);
    const ttlMs = vi.mocked(publish as never as { mock: { calls: unknown[][] } })
      .mock.calls[0]?.[1];
    expect(ttlMs).toBe(300_000);

    const event = db.events[0];
    expect(event?.type).toBe('OTP_REQUESTED');
    expect(JSON.stringify(event)).not.toContain('483920');
  });

  it('answers identically for an unknown account — with NO side effects', async () => {
    const publish = vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher;
    const issue = vi.fn(async () => ({ status: 'issued', code: '1', expiresAtMs: 0 }) as never);
    const { handlers } = makeHandlers({ db, publish, issue });

    const response = await handlers.handleRequest({
      email: 'ghost@bkdash.local',
    });

    expect(response).toEqual({ ok: true });
    expect(issue).not.toHaveBeenCalled();
    expect((publish as never as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('answers identically for a suspended account', async () => {
    const user = db.users.get('admin@bkdash.local')!;
    user.status = 'SUSPENDED';
    const publish = vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher;
    const issue = vi.fn(async () => ({ status: 'issued', code: '1', expiresAtMs: 0 }) as never);
    const { handlers } = makeHandlers({ db, publish, issue });

    const response = await handlers.handleRequest({ email: 'admin@bkdash.local' });

    expect(response).toEqual({ ok: true });
    expect(issue).not.toHaveBeenCalled();
    expect(db.events).toHaveLength(0);
  });

  it('answers identically during the resend cooldown', async () => {
    const publish = vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher;
    const issue = vi.fn(async () => ({ status: 'cooldown', retryAfterMs: 42_000 }) as never);
    const { handlers } = makeHandlers({ db, publish, issue });

    const response = await handlers.handleRequest({ email: 'admin@bkdash.local' });

    expect(response).toEqual({ ok: true });
    expect((publish as never as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('rejects a malformed request message', async () => {
    const { handlers } = makeHandlers({ db });
    await expect(handlers.handleRequest({ email: 'nope' })).rejects.toThrow();
    await expect(handlers.handleRequest('nonsense')).rejects.toThrow();
  });

  it('M1.8: the per-EMAIL limit rides the otp-email scope over one window', async () => {
    const store = scriptedRateLimit([
      { allowed: true, totalHits: 1, retryAfterMs: 0 },
    ]);
    const { handlers } = makeHandlers({
      db,
      rateLimit: store,
      rateLimitConfig: RATE_LIMIT_CONFIG,
    });

    await handlers.handleRequest({ email: 'Admin@BKDash.local' });

    expect(store.hits).toHaveLength(1);
    expect(store.hits[0]?.scope).toBe('otp-email');
    expect(store.hits[0]?.limit).toBe(5);
    expect(store.hits[0]?.windowMs).toBe(900_000);
  });

  it('M1.8: a breached per-EMAIL limit answers the SAME {ok:true} — no code, no command, no audit row', async () => {
    const publish = vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher;
    // Five allowed requests, then the budget is spent.
    const verdicts = Array.from({ length: 5 }, (_, i) => ({
      allowed: true,
      totalHits: i + 1,
      retryAfterMs: 0,
    }));
    verdicts.push({ allowed: false, totalHits: 6, retryAfterMs: 123_000 });
    const store = scriptedRateLimit(verdicts);
    const { handlers } = makeHandlers({
      db,
      publish,
      rateLimit: store,
      rateLimitConfig: RATE_LIMIT_CONFIG,
    });

    for (let i = 0; i < 5; i++) {
      expect(await handlers.handleRequest({ email: 'admin@bkdash.local' })).toEqual({ ok: true });
    }
    // The sixth request: silent suppression, identical response.
    expect(await handlers.handleRequest({ email: 'admin@bkdash.local' })).toEqual({ ok: true });

    expect(publish).toHaveBeenCalledTimes(5);
    expect(db.events).toHaveLength(5);
  });

  it('M1.8: no store wired (bare boots) → the flow runs unlimited', async () => {
    const { handlers } = makeHandlers({ db });
    expect(await handlers.handleRequest({ email: 'admin@bkdash.local' })).toEqual({ ok: true });
  });
});

describe('OtpRpcHandlers — auth.otp.verify', () => {
  let db: FakeDb;
  let tokens: ReturnType<typeof makeTokens>;
  let sessions: ReturnType<typeof makeSessions>;

  beforeEach(() => {
    db = adminDb();
    tokens = makeTokens();
    sessions = makeSessions();
  });

  function make(
    overrides: { verify?: OtpService['verify']; publish?: OtpCommandPublisher; logger?: Logger } = {},
  ): { handlers: OtpRpcHandlers; publish: OtpCommandPublisher } {
    const publish: OtpCommandPublisher =
      overrides.publish ?? (vi.fn().mockResolvedValue(undefined) as unknown as OtpCommandPublisher);
    const handlers = new OtpRpcHandlers({
      prisma: makePrisma(db),
      otp: makeOtp(
        async () => ({ status: 'issued', code: '483920', expiresAtMs: 0 }),
        overrides.verify ?? (async () => ({ status: 'ok' }) as never),
      ),
      otpConfig,
      tokens,
      sessions,
      publishOtp: publish,
      ...(overrides.logger ? { logger: overrides.logger } : {}),
    });
    return { handlers, publish };
  }

  it('verifies ok, activates PENDING→ACTIVE and returns the token pair', async () => {
    const pending: UserRow = {
      id: '018f0000-0000-7cc2-9d3e-000000000002',
      email: 'newbie@bkdash.local',
      role: 'CUSTOMER',
      status: 'PENDING',
      locale: 'ar',
      emailVerifiedAt: null,
    };
    db.users.set(pending.email, pending);
    const { handlers } = make();

    const response = await handlers.handleVerify({
      email: 'newbie@bkdash.local',
      code: '483920',
    });

    expect(response).toMatchObject({
      ok: true,
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      refreshToken: 'refresh.jwt.token',
    });
    expect(pending.status).toBe('ACTIVE');
    expect(pending.emailVerifiedAt).toBeInstanceOf(Date);
    // Audit rows: OTP_VERIFIED + LOGIN with the sid in metadata.
    const types = db.events.map((event) => event.type);
    expect(types).toEqual(['OTP_VERIFIED', 'LOGIN']);
    const loginEvent = db.events[1];
    const sid = (loginEvent?.metadata as { sid?: string })?.sid;
    expect(typeof sid).toBe('string');

    // The session opened INSIDE the login transaction: same sid in, one
    // refresh row created for the pending user.
    expect(sessions.startSession).toHaveBeenCalledTimes(1);
    const startInput = vi.mocked(sessions.startSession).mock.calls[0]?.[1] as {
      userId: string;
      sid: string;
    };
    expect(startInput).toMatchObject({ userId: pending.id, sid });
    expect(db.refreshTokens).toHaveLength(1);
    expect(db.refreshTokens[0]).toMatchObject({ userId: pending.id });

    const signedClaims = vi.mocked(tokens.sign).mock.calls[0]?.[0] as {
      sub: string;
      role: string;
      permissions: string[];
      sid: string;
    };
    expect(signedClaims).toMatchObject({
      sub: pending.id,
      role: 'CUSTOMER',
      permissions: [],
      sid,
    });
  });

  it('keeps an existing emailVerifiedAt (first verification is the proof)', async () => {
    const user = db.users.get('admin@bkdash.local')!;
    const original = user.emailVerifiedAt;
    const { handlers } = make();
    await handlers.handleVerify({ email: 'admin@bkdash.local', code: '483920' });
    expect(user.emailVerifiedAt).toBe(original);
  });

  it('resolves permissions: ADMIN all, STAFF rows, CUSTOMER none', async () => {
    const { handlers } = make();
    await handlers.handleVerify({ email: 'admin@bkdash.local', code: '483920' });
    expect(vi.mocked(tokens.sign).mock.calls[0]?.[0]).toMatchObject({
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
    });

    const staff: UserRow = {
      id: '018f0000-0000-7cc2-9d3e-000000000003',
      email: 'staff@bkdash.local',
      role: 'STAFF',
      status: 'ACTIVE',
      locale: 'en',
      emailVerifiedAt: new Date(),
    };
    db.users.set(staff.email, staff);
    db.permissions.set(staff.id, ['sales:read', 'sales:write']);
    await handlers.handleVerify({ email: staff.email, code: '483920' });
    expect(vi.mocked(tokens.sign).mock.calls[1]?.[0]).toMatchObject({
      role: 'STAFF',
      permissions: ['sales:read', 'sales:write'],
    });
  });

  it('a wrong code audits OTP_FAILED and reports attemptsLeft', async () => {
    const { handlers } = make({
      verify: async () => ({ status: 'invalid', attemptsLeft: 4 }) as never,
    });
    const response = await handlers.handleVerify({
      email: 'admin@bkdash.local',
      code: '000000',
    });

    expect(response).toEqual({ ok: false, reason: 'invalid', attemptsLeft: 4 });
    const event = db.events[0];
    expect(event?.type).toBe('OTP_FAILED');
    expect(event?.metadata).toEqual({ attemptsLeft: 4 });
  });

  it('lockout audits OTP_LOCKED and answers locked', async () => {
    const { handlers } = make({
      verify: async () => ({ status: 'locked' }) as never,
    });
    const response = await handlers.handleVerify({
      email: 'admin@bkdash.local',
      code: '000000',
    });

    expect(response).toEqual({ ok: false, reason: 'locked' });
    expect(db.events.map((event) => event.type)).toEqual(['OTP_LOCKED']);
  });

  it('an expired/never-issued code answers not_found without an audit row', async () => {
    const { handlers } = make({
      verify: async () => ({ status: 'not_found' }) as never,
    });
    const response = await handlers.handleVerify({
      email: 'admin@bkdash.local',
      code: '483920',
    });

    expect(response).toEqual({ ok: false, reason: 'not_found' });
    expect(db.events).toHaveLength(0);
  });

  it('an unknown account answers not_found', async () => {
    const { handlers } = make();
    const response = await handlers.handleVerify({
      email: 'ghost@bkdash.local',
      code: '483920',
    });
    expect(response).toEqual({ ok: false, reason: 'not_found' });
  });

  it('never logs the code or the address', async () => {
    const logger = makeLogger();
    const { handlers } = make({ logger });
    await handlers.handleRequest({ email: 'admin@bkdash.local' });
    await handlers.handleVerify({ email: 'admin@bkdash.local', code: '483920' });

    const line = JSON.stringify(logger.lines);
    expect(line).not.toContain('483920');
    expect(line).not.toContain('admin@bkdash');
  });

  it('the queue names are the message names (wired by the runner)', async () => {
    expect(AUTH_OTP_REQUEST_RPC).toBe('auth.otp.request');
    expect(AUTH_OTP_VERIFY_RPC).toBe('auth.otp.verify');
  });
});
