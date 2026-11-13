import { describe, it, expect, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import {
  AUTH_USER_REGISTERED_EVENT,
  type EventEnvelope,
} from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import { RegisterRpcHandlers } from './register-rpc.handlers.js';

interface UserRow {
  id: string;
  email: string;
  phone: string;
  status: string;
}

interface Db {
  users: UserRow[];
  events: Array<{ type: string; email: string | null; metadata: unknown }>;
  outbox: Array<{ envelope: EventEnvelope; scope: unknown }>;
  /**
   * A concurrent registration that commits BETWEEN the handler's pre-check
   * and its insert: the fake `create` applies it first, so the in-create
   * constraint check fires — the P2002 path.
   */
  concurrent?: UserRow;
}

function makeDb(): Db {
  return { users: [], events: [], outbox: [] };
}

function makePrisma(db: Db): unknown {
  const prisma = {
    user: {
      findUnique: async (args: {
        where: { email?: string; phone?: string };
      }) => {
        if (args.where.email !== undefined) {
          return db.users.find((u) => u.email === args.where.email) ?? null;
        }
        return db.users.find((u) => u.phone === args.where.phone) ?? null;
      },
      create: async (args: { data: Record<string, unknown> }) => {
        // The concurrent registration wins the race first.
        if (db.concurrent) {
          db.users.push(db.concurrent);
          db.concurrent = undefined;
        }
        const row = {
          id: String(args.data['id']),
          email: String(args.data['email']),
          phone: String(args.data['phone']),
          status: String(args.data['status']),
        };
        // Honor the unique constraints the real DB enforces.
        if (db.users.some((u) => u.email === row.email)) {
          throw prismaError('P2002', ['email']);
        }
        if (db.users.some((u) => u.phone === row.phone)) {
          throw prismaError('P2002', ['phone']);
        }
        db.users.push(row);
        return row;
      },
    },
    authEvent: {
      create: async (args: { data: Record<string, unknown> }) => {
        db.events.push(args.data as never);
        return args.data;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return prisma;
}

/** A minimal stand-in for PrismaClientKnownRequestError. */
function prismaError(
  code: string,
  target: string[],
): Error & { code: string; meta: { target: string[] } } {
  return {
    name: 'PrismaClientKnownRequestError',
    message: `Unique constraint failed on ${target.join(',')}`,
    code,
    meta: { target },
  } as Error & { code: string; meta: { target: string[] } };
}

function makeOutbox(db: Db): OutboxService {
  return {
    add: async (_tx: unknown, envelope: EventEnvelope, scope: unknown) => {
      db.outbox.push({ envelope, scope });
    },
  } as unknown as OutboxService;
}

function makeHandlers(db: Db, logger?: Logger): RegisterRpcHandlers {
  return new RegisterRpcHandlers({
    prisma: makePrisma(db) as never,
    outbox: makeOutbox(db),
    ...(logger ? { logger } : {}),
  });
}

const VALID = {
  email: 'New@Example.com',
  phone: '+9647701234567',
  fullName: 'New Customer',
} as const;

describe('RegisterRpcHandlers — auth.register', () => {
  let db: Db;

  beforeEach(() => {
    db = makeDb();
  });

  it('creates a CUSTOMER in PENDING with canonical contacts', async () => {
    const handlers = makeHandlers(db);

    const response = await handlers.handleRegister(VALID);

    expect(response).toEqual({
      ok: true,
      userId: expect.any(String),
    });
    const user = db.users[0];
    expect(user.email).toBe('new@example.com'); // canonical lowercase
    expect(user.phone).toBe('+9647701234567');
    expect(user.status).toBe('PENDING');
  });

  it('writes USER_REGISTERED and publishes the event through the outbox, atomic', async () => {
    const handlers = makeHandlers(db);

    const response = await handlers.handleRegister(VALID, {
      correlationId: 'rpc-corr-9',
    });

    expect(db.events.map((event) => event.type)).toEqual(['USER_REGISTERED']);
    expect(db.outbox).toHaveLength(1);
    const { envelope, scope } = db.outbox[0]!;
    expect(envelope.type).toBe(AUTH_USER_REGISTERED_EVENT);
    expect(envelope.correlationId).toBe('rpc-corr-9');
    expect(envelope.producer).toBe('auth');
    expect(envelope.actor).toEqual({
      userId: (response as { userId: string }).userId,
    });
    expect(envelope.data).toEqual({
      userId: (response as { userId: string }).userId,
      email: 'new@example.com',
      phone: '+9647701234567',
      fullName: 'New Customer',
    });
    expect(scope).toEqual({
      aggregateType: 'User',
      aggregateId: (response as { userId: string }).userId,
    });
  });

  it('a duplicate email fails with a typed reason and NO side effects', async () => {
    db.users.push({
      id: 'existing-1',
      email: 'taken@example.com',
      phone: '+1555000000001',
      status: 'ACTIVE',
    });
    const handlers = makeHandlers(db);

    const response = await handlers.handleRegister({
      ...VALID,
      email: 'TAKEN@example.com',
    });

    expect(response).toEqual({ ok: false, reason: 'duplicate_email' });
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    expect(db.users).toHaveLength(1);
  });

  it('a duplicate phone fails with a typed reason', async () => {
    db.users.push({
      id: 'phone-holder',
      email: 'other@example.com',
      phone: '+9647701234567',
      status: 'ACTIVE',
    });
    const handlers = makeHandlers(db);

    const response = await handlers.handleRegister(VALID);

    expect(response).toEqual({ ok: false, reason: 'duplicate_phone' });
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('a lost race against the unique constraint maps P2002 to the typed reason', async () => {
    // Another registration with the same phone commits between the
    // pre-check and the insert: the constraint fires inside the insert.
    const racer: UserRow = {
      id: 'racer-1',
      email: 'racer@example.com',
      phone: '+9647701234567',
      status: 'PENDING',
    };
    db.concurrent = racer;
    const handlers = makeHandlers(db);

    const response = await handlers.handleRegister(VALID);

    expect(response).toEqual({ ok: false, reason: 'duplicate_phone' });
    // The concurrent row survived; nothing of ours was written.
    expect(db.users).toEqual([racer]);
    expect(db.outbox).toHaveLength(0);
    expect(db.events).toHaveLength(0);
  });

  it('an unexpected database error propagates (not swallowed as a duplicate)', async () => {
    const failing = new RegisterRpcHandlers({
      prisma: {
        user: {
          findUnique: async () => null,
        },
        authEvent: { create: async () => undefined },
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            user: {
              create: async () => {
                throw new Error('connection reset');
              },
            },
          }),
      } as never,
      outbox: makeOutbox(db),
    });

    await expect(failing.handleRegister(VALID)).rejects.toThrow(
      'connection reset',
    );
    expect(db.outbox).toHaveLength(0);
  });
});
