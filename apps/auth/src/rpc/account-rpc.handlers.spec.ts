import { beforeEach, describe, expect, it } from 'vitest';
import { AUTH_USER_DELETED_EVENT, type EventEnvelope } from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import type { SessionService } from '../session/session.service.js';
import { AccountRpcHandlers } from './account-rpc.handlers.js';

/**
 * P0.8: the auth half of `DELETE /v1/me` against a fake DB. The transaction
 * itself is exercised end-to-end by the gateway spec; here the order and the
 * exact anonymisation are pinned.
 */

const CUSTOMER_ID = '018f0000-0000-7cc2-9d3e-0000000000d1';
const STAFF_ID = '018f0000-0000-7cc2-9d3e-0000000000d2';

interface UserRow {
  id: string;
  email: string;
  phone: string;
  fullName: string;
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED';
  emailVerifiedAt: Date | null;
  lastLoginAt: Date | null;
}

interface Db {
  users: UserRow[];
  permissionUserIds: string[];
  events: Array<Record<string, unknown>>;
  outbox: Array<{ envelope: EventEnvelope; scope: unknown }>;
  tokenScrubs: string[];
  tokenRevocations: string[];
}

function customerDb(): Db {
  return {
    users: [
      {
        id: CUSTOMER_ID,
        email: 'real.customer@example.com',
        phone: '+9647701234567',
        fullName: 'Real Customer',
        role: 'CUSTOMER',
        status: 'ACTIVE',
        emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
        lastLoginAt: new Date('2026-02-01T00:00:00Z'),
      },
    ],
    permissionUserIds: [],
    events: [],
    outbox: [],
    tokenScrubs: [],
    tokenRevocations: [],
  };
}

function makePrisma(db: Db): unknown {
  const prisma = {
    user: {
      findUnique: async (args: { where: { id: string }; select?: unknown }) =>
        db.users.find((user) => user.id === args.where.id) ?? null,
      update: async (args: { where: { id: string }; data: Partial<UserRow> }) => {
        const user = db.users.find((row) => row.id === args.where.id);
        if (user === undefined) throw new Error('user not found');
        Object.assign(user, args.data);
        return user;
      },
    },
    userPermission: {
      deleteMany: async (args: { where: { userId: string } }) => {
        const before = db.permissionUserIds.length;
        db.permissionUserIds = db.permissionUserIds.filter(
          (userId) => userId !== args.where.userId,
        );
        return { count: before - db.permissionUserIds.length };
      },
    },
    authEvent: {
      updateMany: async (args: { where: { userId: string } }) => {
        for (const event of db.events) {
          if (event['userId'] === args.where.userId) event['email'] = null;
        }
        return { count: db.events.length };
      },
      create: async (args: { data: Record<string, unknown> }) => {
        db.events.push(args.data);
        return args.data;
      },
    },
    refreshToken: {
      updateMany: async (args: { where: { userId: string } }) => {
        db.tokenScrubs.push(args.where.userId);
        return { count: 1 };
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return prisma;
}

function makeOutbox(db: Db): OutboxService {
  return {
    add: async (_tx: unknown, envelope: EventEnvelope, scope: unknown) => {
      db.outbox.push({ envelope, scope });
    },
  } as unknown as OutboxService;
}

function makeSessions(db: Db): SessionService {
  return {
    revokeAllSessions: async (_tx: unknown, userId: string) => {
      db.tokenRevocations.push(userId);
      return 3;
    },
  } as unknown as SessionService;
}

function makeHandlers(db: Db): AccountRpcHandlers {
  return new AccountRpcHandlers({
    prisma: makePrisma(db) as never,
    sessions: makeSessions(db),
    outbox: makeOutbox(db),
  });
}

describe('AccountRpcHandlers — auth.user.delete', () => {
  let db: Db;

  beforeEach(() => {
    db = customerDb();
  });

  it('anonymises the user, revokes sessions, scrubs and audits in one flow', async () => {
    db.permissionUserIds.push(CUSTOMER_ID);
    db.events.push({
      userId: CUSTOMER_ID,
      email: 'real.customer@example.com',
      type: 'LOGIN',
    });
    const handlers = makeHandlers(db);

    await expect(
      handlers.handleDelete(
        {
          userId: CUSTOMER_ID,
          ip: '203.0.113.7',
          userAgent: 'bkdash-app/1.0',
        },
        { correlationId: 'corr-delete-1' },
      ),
    ).resolves.toEqual({ ok: true });

    const user = db.users[0];
    expect(user).toMatchObject({
      id: CUSTOMER_ID,
      fullName: 'Deleted user',
      status: 'SUSPENDED',
      emailVerifiedAt: null,
      lastLoginAt: null,
    });
    expect(user?.email).toMatch(/^deleted-[0-9a-f-]{36}@deleted\.invalid$/);
    expect(user?.email).not.toContain('real.customer');
    expect(user?.phone).toMatch(/^\+0\d{14}$/);
    expect(user?.phone).not.toBe('+9647701234567');

    expect(db.permissionUserIds).toEqual([]); // the belt for a stale grant
    expect(db.tokenRevocations).toEqual([CUSTOMER_ID]);
    expect(db.tokenScrubs).toEqual([CUSTOMER_ID]);

    // Every past audit address is scrubbed; the deletion row has none.
    expect(db.events.every((event) => event['email'] === null)).toBe(true);
    const audit = db.events.at(-1);
    expect(audit).toMatchObject({
      userId: CUSTOMER_ID,
      type: 'ACCOUNT_DELETED',
      ip: '203.0.113.7',
      userAgent: 'bkdash-app/1.0',
      metadata: { revokedSessions: 3 },
    });

    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]?.envelope.type).toBe(AUTH_USER_DELETED_EVENT);
    expect(db.outbox[0]?.envelope.data).toEqual({ userId: CUSTOMER_ID });
    expect(db.outbox[0]?.envelope.correlationId).toBe('corr-delete-1');
    expect(db.outbox[0]?.scope).toEqual({
      aggregateType: 'User',
      aggregateId: CUSTOMER_ID,
    });
  });

  it('refuses STAFF and ADMIN accounts and writes nothing', async () => {
    db.users.push({
      id: STAFF_ID,
      email: 'staff@bkdash.local',
      phone: '+9647701234568',
      fullName: 'Staff',
      role: 'STAFF',
      status: 'ACTIVE',
      emailVerifiedAt: null,
      lastLoginAt: null,
    });
    const handlers = makeHandlers(db);

    await expect(handlers.handleDelete({ userId: STAFF_ID })).resolves.toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    expect(db.tokenRevocations).toHaveLength(0);
    expect(db.users.find((user) => user.id === STAFF_ID)?.email).toBe('staff@bkdash.local');
  });

  it('answers not_found for an id the auth table does not hold', async () => {
    const handlers = makeHandlers(db);
    await expect(handlers.handleDelete({ userId: STAFF_ID })).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(db.outbox).toHaveLength(0);
  });

  it('is idempotent once the stable placeholder is in place', async () => {
    const handlers = makeHandlers(db);
    await handlers.handleDelete({ userId: CUSTOMER_ID });
    const writes = db.outbox.length;
    const events = db.events.length;

    await expect(handlers.handleDelete({ userId: CUSTOMER_ID })).resolves.toEqual({ ok: true });
    expect(db.outbox).toHaveLength(writes); // no second deletion event
    expect(db.events).toHaveLength(events);
    expect(db.tokenRevocations).toHaveLength(1);
  });

  it('validates the message and refuses a body naming an actor', async () => {
    const handlers = makeHandlers(db);
    await expect(
      handlers.handleDelete({
        userId: CUSTOMER_ID,
        actor: { userId: STAFF_ID },
      }),
    ).rejects.toThrow();
    expect(db.outbox).toHaveLength(0);
  });
});
