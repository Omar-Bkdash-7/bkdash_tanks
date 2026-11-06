import {
  HttpException,
  INestApplication,
  Post,
  Body,
  Controller,
  Injectable,
  UseInterceptors,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types.js';
import request from 'supertest';
import {
  IdempotencyInterceptor,
  purgeExpired,
  requestHash,
} from '@bkdash/idempotency';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AllExceptionsFilter } from '@bkdash/common';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the integration test exercises the app's OWN
// PrismaService and its migrations (the pattern of record, ADR-002).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { IdempotencyHttpRequest, IdempotencyStoreClient } from '@bkdash/idempotency';

type HttpResult = { status: number; body: Record<string, unknown> };

const SCOPE = 'user-1:/things';

/**
 * M0.9.2 verification (docs/tasks/m0.md) against real Postgres and a real
 * Nest HTTP server (supertest), with the app's own PrismaService as the
 * store client:
 *
 * 1. a POST under a key executes once and replays the SAME 201 and body;
 * 2. a second concurrent request under the same live claim is a 409 — the
 *    handler runs exactly once (insert-first, one winner);
 * 3. the same key with a different body is a 422 (hash mismatch);
 * 4. an expired key is treated as absent and re-executes;
 * 5. an expired IN_PROGRESS claim is taken over atomically (no 409);
 * 6. a non-2xx result deletes the claim so the client can retry;
 * 7. the scope keeps different users apart (userId + route path);
 * 8. purging sweeps expired rows while live ones stay.
 */

@Injectable()
class ThingsEffects {
  calls = 0;
  seenBodies: unknown[] = [];
  /** Make the NEXT handler call block until `releaseBlockedCall()`. */
  blockNextCall = false;
  /** Make the NEXT handler call throw an HttpException with this status. */
  failNextWith: number | null = null;
  private releaseBlocked: (() => void) | null = null;

  async run(body: unknown): Promise<unknown> {
    this.calls += 1;
    this.seenBodies.push(body);
    if (this.blockNextCall) {
      this.blockNextCall = false;
      await new Promise<void>((resolve) => {
        this.releaseBlocked = resolve;
      });
    }
    if (this.failNextWith !== null) {
      const status = this.failNextWith;
      this.failNextWith = null;
      throw new HttpException({ status: 'flaky' }, status);
    }
    return { echoed: body, call: this.calls };
  }

  get blocked(): boolean {
    return this.releaseBlocked !== null;
  }

  releaseBlockedCall(): void {
    this.releaseBlocked?.();
    this.releaseBlocked = null;
  }
}

describe('HTTP idempotency interceptor (integration)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let effects: ThingsEffects;

  beforeAll(async () => {
    postgres = await startPostgres();

    // The repository's own deploy path — same command CI and containers run.
    const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'bkdash'],
      {
        cwd: repoRoot,
        env: { ...process.env, BKDASH_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }

    // The interceptor is wired per-route by real services — through the
    // app's own Prisma client, resolved after the module compiles.
    const ref: { prisma: PrismaService } = {
      prisma: undefined as never,
    };
    const bridge: IdempotencyStoreClient = {
      $queryRawUnsafe(query: string, ...values: unknown[]) {
        return ref.prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
          query,
          ...values,
        );
      },
      $executeRawUnsafe(query: string, ...values: unknown[]) {
        return ref.prisma.$executeRawUnsafe(query, ...values);
      },
    };

    const subjectOf = (request: IdempotencyHttpRequest) => {
      const header = request.headers['x-test-user'];
      return typeof header === 'string' && header !== '' ? header : 'anonymous';
    };

    @Controller('things')
    @UseInterceptors(
      new IdempotencyInterceptor({ client: bridge, subjectOf }),
    )
    class ThingsController {
      constructor(public readonly thingsEffects: ThingsEffects) {}

      @Post()
      create(@Body() body: Record<string, unknown> | undefined): unknown {
        return this.thingsEffects.run(body);
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
      controllers: [ThingsController],
      providers: [ThingsEffects],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    ref.prisma = prisma = app.get(PrismaService);
    effects = moduleRef.get(ThingsEffects);
  }, 120_000);

  function post(
    body: unknown,
    key: string,
    user = 'user-1',
  ): Promise<HttpResult> {
    return request(app.getHttpServer())
      .post('/things')
      .set('Idempotency-Key', key)
      .set('x-test-user', user)
      .send(body as object) as unknown as Promise<HttpResult>;
  }

  async function keyRow(
    key: string,
    scope = SCOPE,
  ): Promise<Array<{ status: string; response_code: number | null }>> {
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT status, response_code FROM idempotency_keys
       WHERE "scope" = $1 AND "key" = $2`,
      scope,
      key,
    )) as unknown as Array<{
      status: 'IN_PROGRESS' | 'COMPLETED';
      response_code: number | null;
    }>;
    return rows;
  }

  async function countKeys(key: string): Promise<number> {
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS n FROM idempotency_keys WHERE "key" = $1`,
      key,
    )) as unknown as Array<{ n: number }>;
    return Number(rows[0]['n']);
  }

  /** Polls `predicate` until true; fails with `label` on timeout. */
  async function waitFor(
    label: string,
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 10_000,
  ): Promise<void> {
    const start = Date.now();
    for (;;) {
      if (await predicate()) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`waitFor timed out: ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function expireRow(key: string): Promise<void> {
    await prisma.$executeRawUnsafe(
      `UPDATE idempotency_keys
       SET expires_at = now() - interval '5 seconds'
       WHERE "scope" = $1 AND "key" = $2`,
      SCOPE,
      key,
    );
  }

  it('executes once under a key and replays the same 201 and body', async () => {
    const first = await post({ name: 'a' }, 'replay-1');
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ echoed: { name: 'a' }, call: 1 });
    expect(effects.calls).toBe(1);

    // The row stores the real status code the response carried.
    const stored = await keyRow('replay-1');
    expect(stored).toHaveLength(1);
    expect(stored[0]['status']).toBe('COMPLETED');
    expect(stored[0]['response_code']).toBe(201);

    // A retry with the same key + body replays verbatim, no execution.
    const replayed = await post({ name: 'a' }, 'replay-1');
    expect(replayed.status).toBe(201);
    expect(replayed.body).toEqual({ echoed: { name: 'a' }, call: 1 });
    expect(effects.calls).toBe(1);
  });

  it('gives a second concurrent request a 409 while the first is live', async () => {
    effects.blockNextCall = true; // hold the winner inside its handler

    const callsBefore = effects.calls;
    const seenBefore = effects.seenBodies.length;
    const results: HttpResult[] = [];
    let settled = 0;
    const first = post({ name: 'shared' }, 'concurrent-1').then((r) => {
      results[0] = r;
      return r;
    });
    const second = post({ name: 'shared' }, 'concurrent-1').then((r) => {
      results[1] = r;
      return r;
    });
    first.finally(() => {
      settled += 1;
    });
    second.finally(() => {
      settled += 1;
    });
    const both = Promise.all([first, second]);

    // The conflict lands while the winner still runs (row IN_PROGRESS).
    await waitFor('exactly one handler call', () =>
      effects.calls === callsBefore + 1,
    );
    await waitFor('the conflicting request settled', () => settled >= 1);
    await waitFor(
      'the live claim is in progress with its handler blocked',
      async () => {
        const rows = (await prisma.$queryRawUnsafe(
          `SELECT status FROM idempotency_keys
           WHERE "scope" = $1 AND "key" = 'concurrent-1'
           AND expires_at > now()`,
          SCOPE,
        )) as unknown as Array<{ status: 'IN_PROGRESS' | 'COMPLETED' }>;
        return (
          rows.length === 1 &&
          rows[0]['status'] === 'IN_PROGRESS' &&
          effects.blocked
        );
      },
    );

    effects.releaseBlockedCall(); // unblock the winner
    await both;

    // One executed to 201, the other was 409 — the handler ran ONCE.
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    const conflicts = results.filter((r) => r.status === 409);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].body['code']).toBe('CONFLICT');
    expect(conflicts[0].body['message']).toContain('still in progress');
    expect(effects.calls).toBe(callsBefore + 1); // the handler ran ONCE
    expect(effects.seenBodies.slice(seenBefore)).toEqual([{ name: 'shared' }]);

    // and the winner's completion is recorded.
    const stored = await keyRow('concurrent-1');
    expect(stored[0]['status']).toBe('COMPLETED');
    expect(stored[0]['response_code']).toBe(201);
  });

  it('rejects the same key with a different body (422)', async () => {
    const first = await post({ name: 'orig' }, 'mismatch-1');
    expect(first.status).toBe(201);
    expect(await keyRow('mismatch-1')).toHaveLength(1);
    const callsAfterFirst = effects.calls;

    const replayAttempt = await post({ name: 'CHANGED' }, 'mismatch-1');
    expect(replayAttempt.status).toBe(422);
    expect(replayAttempt.body['code']).toBe('VALIDATION_FAILED');
    expect(replayAttempt.body['message']).toContain(
      'already used for a different request',
    );
    expect(effects.calls).toBe(callsAfterFirst); // never executed
  });

  it('treats an expired key as absent and re-executes', async () => {
    const first = await post({ name: 'exp' }, 'expired-1');
    expect(first.status).toBe(201);
    expect(await keyRow('expired-1')).toHaveLength(1);
    const callsAfterFirst = effects.calls;

    await expireRow('expired-1'); // the 24 h clock ran out
    const fresh = await post({ name: 'exp' }, 'expired-1');
    expect(fresh.status).toBe(201);
    // a NEW execution (call id advanced), not a replay
    expect(fresh.body['call']).toBe(callsAfterFirst + 1);
    expect(effects.calls).toBe(callsAfterFirst + 1);

    const stored = await keyRow('expired-1');
    expect(stored[0]['status']).toBe('COMPLETED');
    expect(stored[0]['response_code']).toBe(201);
  });

  it('takes over an expired IN_PROGRESS claim instead of 409', async () => {
    // A dead consumer stranded a claim; its expiry window has passed.
    await prisma.$executeRawUnsafe(
      `INSERT INTO idempotency_keys ("scope", "key", "request_hash", "status", expires_at)
       VALUES ($1, $2, $3, 'IN_PROGRESS', now() - interval '5 seconds')`,
      SCOPE,
      'takeover-1',
      requestHash('POST', '/things', { name: 't' }),
    );
    const callsBefore = effects.calls;

    // Same key + same body: the take-over EXECUTES (expired counts as
    // absent) rather than 409ing on the stranded row.
    const response = await post({ name: 't' }, 'takeover-1');
    expect(response.status).toBe(201);
    expect(response.body['call']).toBe(callsBefore + 1);
    expect(effects.calls).toBe(callsBefore + 1);

    const stored = await keyRow('takeover-1');
    expect(stored[0]['status']).toBe('COMPLETED');
  });

  it('deletes the claim on a non-2xx result so a retry can execute', async () => {
    const callsBefore = effects.calls;
    effects.failNextWith = 503; // first attempt fails
    const failed = await post({ name: 'f' }, 'retry-1');
    expect(failed.status).toBe(503);
    expect(failed.body['code']).toBe('SERVICE_UNAVAILABLE');
    expect(effects.calls).toBe(callsBefore + 1);

    // The claim was removed — the client may retry the same key.
    expect(await keyRow('retry-1')).toHaveLength(0);

    const retried = await post({ name: 'f' }, 'retry-1');
    expect(retried.status).toBe(201);
    expect(retried.body['call']).toBe(callsBefore + 2);
    expect(effects.calls).toBe(callsBefore + 2);
    expect(await keyRow('retry-1')).toHaveLength(1);
  });

  it('scopes claims per user: the same key executes for another user', async () => {
    const first = await post({ name: 's' }, 'scoped-1', 'user-1');
    expect(first.status).toBe(201);
    expect(first.body['call']).toBe(effects.calls); // this run was the latest
    const callsAfterFirst = effects.calls;
    expect(await keyRow('scoped-1')).toHaveLength(1); // scope user-1:/things

    // Another user's same key + SAME body under the same route: separate
    // scope → executes for them.
    const other = await post({ name: 's' }, 'scoped-1', 'user-2');
    expect(other.status).toBe(201);
    expect(other.body['call']).toBe(callsAfterFirst + 1);
    expect(effects.calls).toBe(callsAfterFirst + 1);
    expect(await keyRow('scoped-1', 'user-2:/things')).toHaveLength(1);
  });

  it('purges expired rows and keeps live ones', async () => {
    await prisma.$executeRawUnsafe(
      `INSERT INTO idempotency_keys ("scope", "key", "request_hash", "status", created_at, expires_at)
       VALUES ('purge:/x', 'purge-expired', $1, 'COMPLETED', now() - interval '2 hours', now() - interval '1 second')`,
      'f'.repeat(64),
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO idempotency_keys ("scope", "key", "request_hash", "status", created_at, expires_at)
       VALUES ('purge:/x', 'purge-live', $1, 'COMPLETED', now() - interval '2 hours', now() + interval '1 hour')`,
      'f'.repeat(64),
    );

    const removed = await purgeExpired(prisma);
    expect(removed).toBe(1); // every key is scoped; only the dead one is gone
    expect(await countKeys('purge-expired')).toBe(0);
    expect(await countKeys('purge-live')).toBe(1);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });
});
