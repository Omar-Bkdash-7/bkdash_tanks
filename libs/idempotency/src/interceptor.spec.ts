import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common';
import { EMPTY, defer, of, throwError } from 'rxjs';
import { lastValueFrom } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdempotencyInterceptor } from './interceptor.js';
import type { IdempotencyHttpRequest } from './interceptor.js';
import { IDEMPOTENCY_KEY_MAX } from './limits.js';
import { requestHash } from './hash.js';
import { UPDATE_COMPLETE } from './store.js';

/**
 * Scripted raw-SQL double (FIFO per op) + recorded calls — the interceptor
 * is tested against the structural `IdempotencyStoreClient`; the SQL's
 * storage semantics (expiry filters, conflicts) are pinned in store.spec.ts
 * and proven live in the integration suite.
 */
function makeClient(scripted: {
  queries?: Array<Array<Record<string, unknown>>>;
  executes?: number[];
}) {
  const calls: { op: 'query' | 'execute'; query: string; values: unknown[] }[] =
    [];
  const queryQueue = [...(scripted.queries ?? [])];
  const executeQueue = [...(scripted.executes ?? [])];
  const client = {
    $queryRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      calls.push({ op: 'query', query, values });
      return queryQueue.shift() ?? [];
    }),
    $executeRawUnsafe: vi.fn(async (query: string, ...values: unknown[]) => {
      calls.push({ op: 'execute', query, values });
      return executeQueue.shift() ?? 0;
    }),
  };
  return { client, calls };
}

interface ContextOptions {
  header?: string;
  method?: string;
  path?: string;
  body?: unknown;
  user?: unknown;
  statusCode?: number;
}

/** Fake HTTP execution context with an express-shaped request/response. */
function makeContext(options: ContextOptions) {
  const response = {
    statusCode: options.statusCode ?? 200,
    statusCalls: [] as number[],
    status(
      this: { statusCode: number; statusCalls: number[] },
      code: number,
    ): unknown {
      this.statusCode = code;
      this.statusCalls.push(code);
      return this;
    },
  };
  const request: IdempotencyHttpRequest = {
    method: options.method ?? 'POST',
    headers:
      options.header === undefined
        ? {}
        : { 'idempotency-key': options.header },
    path: options.path ?? '/things',
    body: options.body,
    user: options.user,
  };
  const context = {
    getType(): string {
      return 'http';
    },
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
    getHandler: () => function handler(): void {
      /* metadata-less callback */
    },
    getClass: () => class FakeController {},
  } as unknown as ExecutionContext;
  return { context, request, response, statusCalls: response.statusCalls };
}

/** A CallHandler counting real subscriptions (Nest subscribes the value). */
function handler(value: unknown): {
  handle: CallHandler['handle'];
  subscribes(): number;
} {
  let subscribes = 0;
  const observable = defer(async () => {
    subscribes += 1;
    return value;
  });
  const handle = vi.fn(() => observable);
  return { handle, subscribes: () => subscribes };
}

function inProgressRow(hash: string) {
  return {
    scope: 'anonymous:/things',
    key: 'k-1',
    request_hash: hash,
    status: 'IN_PROGRESS',
    response_code: null,
    response_body: null,
    created_at: '2026-11-04T10:00:00.000Z',
    expires_at: '2026-11-06T10:00:00.000Z',
  };
}

function completedRow(hash: string, responseCode: number, body: unknown) {
  return {
    scope: 'anonymous:/things',
    key: 'k-1',
    request_hash: hash,
    status: 'COMPLETED',
    response_code: responseCode,
    response_body: body,
    created_at: '2026-11-04T10:00:00.000Z',
    expires_at: '2026-11-06T10:00:00.000Z',
  };
}

describe('IdempotencyInterceptor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T00:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes requests without an Idempotency-Key straight through', async () => {
    const { client, calls } = makeClient({});
    const { context } = makeContext({ body: { a: 1 } });
    const next = handler({ handled: true });
    const interceptor = new IdempotencyInterceptor({ client });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toEqual({ handled: true });

    expect(calls).toHaveLength(0); // no SQL happened
    expect(next.subscribes()).toBe(1); // the handler ran, untouched
  });

  it('passes through for an empty header or a non-HTTP context', async () => {
    const { client, calls } = makeClient({});
    const interceptor = new IdempotencyInterceptor({ client });

    const blank = await interceptor.intercept(
      makeContext({ header: '   ' }).context,
      { handle: () => of('ok') },
    );
    await expect(lastValueFrom(blank)).resolves.toBe('ok');

    const nonHttp = {
      getType: () => 'rabbitmq',
      switchToHttp: () => ({
        getRequest: () => ({}),
        getResponse: () => ({}),
      }),
      getHandler: () => () => undefined,
      getClass: () => class {},
    } as unknown as ExecutionContext;
    const passthrough = await interceptor.intercept(nonHttp, {
      handle: () => of('ok'),
    });
    await expect(lastValueFrom(passthrough)).resolves.toBe('ok');

    expect(calls).toHaveLength(0);
  });

  it('rejects keys longer than the VARCHAR(100) column before any SQL', async () => {
    const { client, calls } = makeClient({});
    const { context } = makeContext({ header: 'k'.repeat(IDEMPOTENCY_KEY_MAX + 1) });
    const interceptor = new IdempotencyInterceptor({ client });

    await expect(
      interceptor.intercept(context, { handle: () => of('never') }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(calls).toHaveLength(0);
  });

  it('claims insert-first, runs the handler and records the real response', async () => {
    const { client, calls } = makeClient({ executes: [1, 1] });
    const { context, response, statusCalls } = makeContext({
      header: 'k-1',
      body: { a: 1 },
      statusCode: 201, // Nest pre-set the POST route's 201 before the chain
    });
    const next = handler({ ok: true });
    const interceptor = new IdempotencyInterceptor({ client });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toEqual({ ok: true });

    // insert-first: claim, then the response record — nothing else
    expect(calls.map((c) => c.op)).toEqual(['execute', 'execute']);
    expect(calls[0].query).toContain('INSERT INTO idempotency_keys');
    // scope = userId + route path; hash = sha256(method, path, body)
    expect(calls[0].values[0]).toBe('anonymous:/things'); // default subject
    expect(calls[0].values[1]).toBe('k-1');
    expect(calls[0].values[2]).toMatch(/^[0-9a-f]{64}$/);
    // default TTL of 24 hours: 2026-11-05T00:00:00Z + 24h (fake clock)
    expect(calls[0].values[3]).toBe('2026-11-06T00:00:00.000Z');
    // the complete update stores the REAL status code and body
    expect(calls[1].query).toBe(UPDATE_COMPLETE);
    expect(calls[1].values).toEqual([
      'anonymous:/things',
      'k-1',
      201,
      JSON.stringify({ ok: true }),
      calls[0].values[2],
    ]);
    // Nest owns the success-path status; the interceptor does not re-set it
    expect(statusCalls).toHaveLength(0);
    expect(response.statusCode).toBe(201);
  });

  it('honors subjectOf + route path in the scope and a custom TTL', async () => {
    const { client, calls } = makeClient({ executes: [1, 1] });
    const user = { id: '7f8f2c55-0ad9-4f6f-9d7d-5c3d5a1be8a1' };
    const { context } = makeContext({
      header: 'k',
      path: '/things/9/lines',
      user,
    });
    const interceptor = new IdempotencyInterceptor({
      client,
      ttlHours: 1,
      subjectOf: (request) => String((request.user as { id: string }).id),
    });
    const next = handler('done');

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toBe('done');

    expect(next.subscribes()).toBe(1);
    expect(calls[0].values[0]).toBe(
      '7f8f2c55-0ad9-4f6f-9d7d-5c3d5a1be8a1:/things/9/lines',
    );
    // ttlHours 1: 2026-11-05T00:00:00Z + 1h (fake clock)
    expect(calls[0].values[3]).toBe('2026-11-05T01:00:00.000Z');
  });

  it('extracts the default subject from request.user (id → sub → userId)', async () => {
    // two intercepts, each [claim, complete]
    const { client, calls } = makeClient({ executes: [1, 1, 1, 1] });
    const subContext = makeContext({ header: 'k', user: { sub: 'sub-42' } });
    const userIdContext = makeContext({ header: 'k', user: { userId: 42 } });
    const interceptor = new IdempotencyInterceptor({ client });

    await interceptor.intercept(subContext.context, handler(1));
    await interceptor.intercept(userIdContext.context, handler(1));

    expect(calls[0].values[0]).toBe('sub-42:/things');
    expect(calls[2].values[0]).toBe('42:/things');
  });

  it('deletes the claim when the handler throws so a retry can execute', async () => {
    const { client, calls } = makeClient({ executes: [1, 1] });
    const { context } = makeContext({ header: 'k-1', body: null });
    const failing: CallHandler = {
      handle: () => throwError(() => new Error('boom')),
    };
    const interceptor = new IdempotencyInterceptor({ client });

    // the rethrow surfaces from the async intercept itself
    await expect(interceptor.intercept(context, failing)).rejects.toThrow(
      'boom',
    );
    expect(calls[1].query).toContain('DELETE FROM idempotency_keys');
    expect(calls[1].values).toEqual(['anonymous:/things', 'k-1']);
  });

  it('deletes the claim for a resolved non-2xx result (client can retry)', async () => {
    const { client, calls } = makeClient({ executes: [1, 1] });
    const { context, response } = makeContext({ header: 'k-1' });
    const next: CallHandler = {
      handle: () =>
        defer(async () => {
          response.statusCode = 503; // a controller writing its own failure
          return null;
        }),
    };
    const interceptor = new IdempotencyInterceptor({ client });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toBeNull();

    // exactly [claim, delete] — no completion was recorded
    expect(calls.map((c) => c.op)).toEqual(['execute', 'execute']);
    expect(calls[1].query).toContain('DELETE FROM idempotency_keys'); // discarded
  });

  it('records a body-less response with a null JSON body', async () => {
    const { client, calls } = makeClient({ executes: [1, 1] });
    const { context } = makeContext({ header: 'k-1', statusCode: 204 });
    const next = handler(undefined);
    const interceptor = new IdempotencyInterceptor({ client });

    await interceptor.intercept(context, next);

    expect(calls[1].values[2]).toBe(204);
    expect(calls[1].values[3]).toBe('null');
  });

  it('maps a conflicting claim to 409 (still in progress)', async () => {
    // The row must record the hash the interceptor computed for THIS request.
    const { client, calls } = makeClient({
      executes: [0],
      queries: [[inProgressRow(requestHash('POST', '/things', { a: 1 }))]],
    });
    const { context } = makeContext({ header: 'k-1', body: { a: 1 } });
    const next = handler({ never: true });
    const interceptor = new IdempotencyInterceptor({ client });

    // mapExisting throws inside the async intercept — a rejection of it.
    await expect(interceptor.intercept(context, next)).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(next.subscribes()).toBe(0); // the handler never ran
    expect(calls[0].query).toContain('INSERT INTO idempotency_keys');
    expect(calls[1].op).toBe('query');
  });

  it('rejects a hash mismatch with 422 and never executes the handler', async () => {
    // The stored hash is some other request's — it can never equal the one
    // computed for { changed: 1 }, which maps to 422.
    const { client } = makeClient({
      executes: [0],
      queries: [[completedRow('b'.repeat(64), 200, { old: true })]],
    });
    const { context } = makeContext({ header: 'k-1', body: { changed: 1 } });
    const next = handler({ changed: true });
    const interceptor = new IdempotencyInterceptor({ client });

    await expect(interceptor.intercept(context, next)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );

    expect(next.subscribes()).toBe(0);
  });

  it('replays COMPLETED rows: stored status code and body, no execution', async () => {
    const hash = requestHash('POST', '/things', { a: 1 });
    const { client, calls } = makeClient({
      executes: [0],
      queries: [[completedRow(hash, 201, { ok: 'stored' })]],
    });
    const { context, response, statusCalls } = makeContext({
      header: 'k-1',
      body: { a: 1 }, // the same canonical request as the stored row
      statusCode: 201, // Nest pre-set the route status
    });
    const next = handler({ ok: 'fresh' });
    const interceptor = new IdempotencyInterceptor({ client });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toEqual({ ok: 'stored' });

    expect(next.subscribes()).toBe(0);
    // the interceptor re-applies the stored code (Nest's pre-set lost)
    expect(statusCalls).toEqual([201]);
    expect(response.statusCode).toBe(201);
    expect(calls).toHaveLength(2);
  });

  it('retries the claim when the conflicting row already expired', async () => {
    // First claim conflicts, the SELECT finds nothing live (expired inside
    // the window) → the retry claim takes the row over and executes.
    const { client, calls } = makeClient({
      executes: [0, 1, 1],
      queries: [[]],
    });
    const { context } = makeContext({ header: 'k-1' });
    const next = handler({ ok: true });
    const interceptor = new IdempotencyInterceptor({ client });

    const stream = await interceptor.intercept(context, next);
    await expect(lastValueFrom(stream)).resolves.toEqual({ ok: true });

    expect(calls.filter((c) => c.op === 'execute')).toHaveLength(3);
    expect(calls[0].query).toContain('INSERT INTO idempotency_keys');
    expect(calls[1].op).toBe('query');
    expect(calls[2].query).toContain('INSERT INTO idempotency_keys');
  });

  it('stays 409 when the conflict persists without an expiration', async () => {
    const { client } = makeClient({
      executes: [0, 0, 0],
      queries: [[], [], []],
    });
    const { context } = makeContext({ header: 'k-1' });
    const interceptor = new IdempotencyInterceptor({ client });

    await expect(
      interceptor.intercept(context, { handle: () => EMPTY }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('validates the options at construction', () => {
    expect(
      () => new IdempotencyInterceptor(undefined as never),
    ).toThrow(/client.*required/s);
    expect(() => new IdempotencyInterceptor({ client: {} as never, ttlHours: 0 }))
      .toThrow(/ttlHours must be a positive integer/);
    expect(() => new IdempotencyInterceptor({ client: {} as never, ttlHours: 1.5 }))
      .toThrow(/ttlHours must be a positive integer/);
  });
});
