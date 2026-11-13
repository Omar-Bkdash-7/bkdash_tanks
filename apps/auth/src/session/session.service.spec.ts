import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import { AUTH_SESSION_REVOKED_EVENT, type EventEnvelope } from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import { SessionService, sha256 } from './session.service.js';
import type { RefreshConfig } from './session.config.js';
import type { TokenService } from '../token/token.service.js';

/**
 * The presented tokens are fixed strings whose SHA-256 the fake rows carry;
 * the fake `verifyRefreshToken` resolves them to claims.
 */
const PRESENTED = 'presented-refresh-token';
const PRESENTED_HASH = sha256(PRESENTED);
const ROTATED_SUFFIX = 'rotated';

interface RefreshRow {
  id: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  revokedAt: Date | null;
  replacedById: string | null;
  lastUsedAt: Date | null;
  expiresAt?: Date;
}

interface Db {
  refreshTokens: RefreshRow[];
  events: Array<{ type: string; userId: string | null; metadata: unknown }>;
  outbox: Array<{ envelope: EventEnvelope; scope: unknown }>;
  users: Map<
    string,
    { id: string; role: string; status: string; email: string }
  >;
  permissions: Map<string, string[]>;
}

const FAMILY = '018f0000-0000-7cc2-9d3e-0000000000f1';
const SID = '018f0000-0000-7cc2-9d3e-0000000000f2';
const USER_ID = '018f0000-0000-7cc2-9d3e-0000000000f3';
const ROW_ID = '018f0000-0000-7cc2-9d3e-0000000000f4';

function adminDb(): Db {
  return {
    refreshTokens: [
      {
        id: ROW_ID,
        userId: USER_ID,
        familyId: FAMILY,
        tokenHash: PRESENTED_HASH,
        revokedAt: null,
        replacedById: null,
        lastUsedAt: null,
      },
    ],
    events: [],
    outbox: [],
    users: new Map([
      [
        USER_ID,
        { id: USER_ID, role: 'ADMIN', status: 'ACTIVE', email: 'admin@bkdash.local' },
      ],
    ]),
    permissions: new Map(),
  };
}

function makePrisma(db: Db): unknown {
  const prisma = {
    refreshToken: {
      findUnique: async (args: { where: { id: string } }) =>
        db.refreshTokens.find((row) => row.id === args.where.id) ?? null,
      create: async (args: { data: Record<string, unknown> }) => {
        // Defaults the real DB applies (revokedAt NULL etc.) — without them
        // the fake updateMany's `revokedAt: null` filter can't see the row.
        db.refreshTokens.push({
          revokedAt: null,
          replacedById: null,
          lastUsedAt: null,
          ...args.data,
        } as unknown as RefreshRow);
        return args.data;
      },
      updateMany: async (args: {
        where: { id?: string; userId?: string; familyId?: string; revokedAt?: null };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const row of db.refreshTokens) {
          if (args.where.id !== undefined && row.id !== args.where.id) continue;
          if (
            args.where.userId !== undefined &&
            row.userId !== args.where.userId
          ) {
            continue;
          }
          if (
            args.where.familyId !== undefined &&
            row.familyId !== args.where.familyId
          ) {
            continue;
          }
          if (args.where.revokedAt === null && row.revokedAt !== null) continue;
          Object.assign(row, args.data);
          count++;
        }
        return { count };
      },
    },
    authEvent: {
      create: async (args: { data: Record<string, unknown> }) => {
        db.events.push(args.data as never);
        return args.data;
      },
    },
    user: {
      findUnique: async (args: { where: { id: string } }) =>
        db.users.get(args.where.id) ?? null,
    },
    userPermission: {
      findMany: async (args: { where: { userId: string } }) =>
        (db.permissions.get(args.where.userId) ?? []).map((permission) => ({
          permission,
        })),
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return prisma;
}

function makeTokens(db: Db): TokenService & {
  sign: ReturnType<typeof vi.fn>;
  signRefreshToken: ReturnType<typeof vi.fn>;
  verifyRefreshToken: ReturnType<typeof vi.fn>;
} {
  const tokens = {
    sign: vi.fn().mockResolvedValue({
      accessToken: 'new-access-token',
      expiresInSeconds: 900,
    }),
    signRefreshToken: vi.fn(async (input: { jti: string }) =>
      `${PRESENTED}-${ROTATED_SUFFIX}-${input.jti}`,
    ),
    verifyRefreshToken: vi.fn(async (token: string) => {
      if (token !== PRESENTED) {
        throw new Error('bad signature');
      }
      const row = db.refreshTokens.find((r) => r.tokenHash === PRESENTED_HASH);
      return {
        sub: USER_ID,
        sid: SID,
        familyId: row?.familyId ?? FAMILY,
        jti: row?.id ?? ROW_ID,
        exp: Math.floor(Date.now() / 1000) + 1000,
      };
    }),
  };
  return tokens as unknown as TokenService & {
    sign: ReturnType<typeof vi.fn>;
    signRefreshToken: ReturnType<typeof vi.fn>;
    verifyRefreshToken: ReturnType<typeof vi.fn>;
  };
}

function makeOutbox(db: Db): OutboxService {
  return {
    add: async (_tx: unknown, envelope: EventEnvelope, scope: unknown) => {
      db.outbox.push({ envelope, scope });
    },
  } as unknown as OutboxService;
}

const refreshConfig: RefreshConfig = { ttlSeconds: 2_592_000 };

function makeService(db: Db, logger?: Logger): {
  sessions: SessionService;
  tokens: ReturnType<typeof makeTokens>;
} {
  const tokens = makeTokens(db);
  const sessions = new SessionService({
    prisma: makePrisma(db) as never,
    tokens: tokens as unknown as TokenService,
    refreshConfig,
    outbox: makeOutbox(db),
    ...(logger ? { logger } : {}),
  });
  return { sessions, tokens };
}

describe('SessionService', () => {
  let db: Db;

  beforeEach(() => {
    db = adminDb();
  });

  it('startSession stores ONLY the SHA-256 with jti = row id and the right expiry', async () => {
    const { sessions } = makeService(db);

    const started = await sessions.startSession(makePrisma(db) as never, {
      userId: USER_ID,
      sid: SID,
    });

    expect(started.familyId).toBeDefined();
    const rows = db.refreshTokens;
    expect(rows).toHaveLength(2);
    const row = rows[1];
    expect(row.id).toBeDefined();
    expect(row.familyId).toBe(started.familyId);
    // The token itself is never stored — only a digest (and never a JWT).
    expect(JSON.stringify(row)).not.toContain('refresh');
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    // expiry = now + ttl (30 days default, allow scheduling slop)
    const expiresAt = row.expiresAt as Date;
    const expected = Date.now() + refreshConfig.ttlSeconds * 1000;
    expect(Math.abs(expiresAt.getTime() - expected)).toBeLessThan(5_000);
  });

  it('rotate mints a fresh pair in the SAME family and revokes the old row', async () => {
    const { sessions } = makeService(db);

    const outcome = await sessions.rotate(PRESENTED, {
      correlationId: 'corr-1',
    });

    expect(outcome.status).toBe('rotated');
    if (outcome.status !== 'rotated') return;
    expect(outcome.accessToken).toBe('new-access-token');
    expect(outcome.refreshToken).toContain(ROTATED_SUFFIX);

    const oldRow = db.refreshTokens[0];
    expect(oldRow.revokedAt).toBeInstanceOf(Date);
    expect(oldRow.lastUsedAt).toBeInstanceOf(Date);
    const newRow = db.refreshTokens[1];
    expect(newRow.familyId).toBe(FAMILY);
    expect(oldRow.replacedById).toBe(newRow.id);
    expect(newRow.tokenHash).toBe(sha256(outcome.refreshToken));

    // The fresh access token rides `new-access-token` with a re-resolved
    // permission set (asserted in its own test below).
  });

  it('rotate re-resolves role and permissions from the database', async () => {
    db.users.set(USER_ID, {
      id: USER_ID,
      role: 'STAFF',
      status: 'ACTIVE',
      email: 'staff@bkdash.local',
    });
    db.permissions.set(USER_ID, ['sales:read']);
    const { sessions, tokens } = makeService(db);

    await sessions.rotate(PRESENTED);

    const claims = vi.mocked(tokens.sign).mock.calls[0]?.[0] as {
      sub: string;
      role: string;
      permissions: string[];
      sid: string;
    };
    expect(claims).toMatchObject({
      sub: USER_ID,
      role: 'STAFF',
      permissions: ['sales:read'],
      sid: SID,
    });
  });

  it('reuse of a rotated token revokes the whole family, audits and emits the event', async () => {
    // Rotate once legitimately: the old row is now revoked, its bytes are
    // PRESENTED.
    const { sessions } = makeService(db);
    const first = await sessions.rotate(PRESENTED);
    expect(first.status).toBe('rotated');

    // Present the SAME (now rotated-away) token again — possible theft.
    const second = await sessions.rotate(PRESENTED);

    expect(second.status).toBe('reuse');
    // EVERY family row is dead.
    for (const row of db.refreshTokens) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    // TOKEN_REUSE_DETECTED audited with the jti, never any token bytes.
    const audit = db.events.find((event) => event.type === 'TOKEN_REUSE_DETECTED');
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain(PRESENTED);
    expect(
      (audit?.metadata as { jti?: string })?.jti,
    ).toBe(ROW_ID);
    // auth.session.revoked {sid} went through the outbox, atomic.
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.envelope.type).toBe(AUTH_SESSION_REVOKED_EVENT);
    expect(db.outbox[0]?.envelope.data).toEqual({ sid: SID });
    expect(db.outbox[0]?.scope).toEqual({
      aggregateType: 'User',
      aggregateId: USER_ID,
    });
  });

  it('bytes that were never issued under a live jti are reuse too', async () => {
    // Tamper: same row, different tokenHash than the presented bytes carry.
    db.refreshTokens[0].tokenHash = sha256('some-other-token');
    const { sessions } = makeService(db);

    const outcome = await sessions.rotate(PRESENTED);

    expect(outcome.status).toBe('reuse');
    for (const row of db.refreshTokens) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    expect(db.outbox).toHaveLength(1);
  });

  it('an unknown jti or an unverifiable token is simply invalid', async () => {
    const { sessions } = makeService(db);
    expect(await sessions.rotate('not-our-token')).toEqual({ status: 'invalid' });
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('a suspended user can rotate nothing — family dies silently', async () => {
    db.users.set(USER_ID, {
      id: USER_ID,
      role: 'ADMIN',
      status: 'SUSPENDED',
      email: 'admin@bkdash.local',
    });
    const { sessions } = makeService(db);

    const outcome = await sessions.rotate(PRESENTED);

    expect(outcome.status).toBe('invalid');
    for (const row of db.refreshTokens) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    // No theft audit — M1.6's suspension flow owns that event.
    expect(db.events).toHaveLength(0);
    expect(db.outbox).toHaveLength(0);
  });

  it('logout revokes the family, audits LOGOUT and emits the event', async () => {
    const { sessions } = makeService(db);

    const outcome = await sessions.logout(PRESENTED, { correlationId: 'corr-2' });

    expect(outcome.status).toBe('revoked');
    for (const row of db.refreshTokens) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    expect(db.events.map((event) => event.type)).toEqual(['LOGOUT']);
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.envelope.data).toEqual({ sid: SID });
  });

  it('logout with an unknown, stale or unverifiable token is a NO-OP', async () => {
    const { sessions } = makeService(db);
    expect(await sessions.logout('junk')).toEqual({ status: 'noop' });
    expect(db.events).toHaveLength(0);
    expect(db.outbox).toHaveLength(0);

    // Already-rotated: a second-tab logout, NOT theft — and no event.
    await sessions.rotate(PRESENTED);
    const outcome = await sessions.logout(PRESENTED);

    expect(outcome).toEqual({ status: 'noop' });
    expect(db.events).toHaveLength(0);
    // A legitimate rotation emits NOTHING through the outbox.
    expect(db.outbox).toHaveLength(0);
  });

  it('revokeAllSessions (M1.6 suspension) revokes EVERY live row of the user in the caller tx', async () => {
    // Two families for the user + one of another user.
    const { sessions } = makeService(db);
    await sessions.rotate(PRESENTED); // family 1: 2 rows
    const strangerRow: RefreshRow = {
      id: '018f0000-0000-7cc2-9d3e-0000000000ff',
      userId: '018f0000-0000-7cc2-9d3e-0000000000fe',
      familyId: '018f0000-0000-7cc2-9d3e-0000000000fd',
      tokenHash: sha256('stranger-token'),
      revokedAt: null,
      replacedById: null,
      lastUsedAt: null,
    };
    db.refreshTokens.push(strangerRow);

    const revoked = await sessions.revokeAllSessions(
      makePrisma(db) as never,
      USER_ID,
      { correlationId: 'corr-3', actorId: 'admin-id' },
    );

    expect(revoked).toBe(1); // only the user's LIVE rows (rotation
    // already revoked the first; the new one dies here)
    for (const row of db.refreshTokens) {
      if (row.userId === USER_ID) {
        expect(row.revokedAt).toBeInstanceOf(Date);
      }
    }
    expect(strangerRow.revokedAt).toBeNull(); // the stranger: untouched
    // The user-wide variant of the event, scoped to the user.
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.envelope.type).toBe(AUTH_SESSION_REVOKED_EVENT);
    expect(db.outbox[0]?.envelope.data).toEqual({ userId: USER_ID });
    expect(db.outbox[0]?.envelope.actor).toEqual({ userId: 'admin-id' });
    expect(db.outbox[0]?.scope).toEqual({
      aggregateType: 'User',
      aggregateId: USER_ID,
    });
    // The STATUS_CHANGED audit belongs to the CALLER — nothing here.
    expect(db.events).toHaveLength(0);
  });
});
