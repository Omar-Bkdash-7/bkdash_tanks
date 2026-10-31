import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { nextDocNo } from '@bkdash/common';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the M0.6 integration test exercises the app's
// OWN PrismaService and its migrations (the pattern of record, ADR-002).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M0.6 verification: the template app applies its migration (the six common
 * tables of docs/design/03-common-tables.md) and `nextDocNo` is goroutine-safe
 * under Postgres row locking — 20 concurrent callers must receive exactly
 * 1..20, and a fresh scope or period must restart at 1. A rolled-back
 * transaction must leave no gap.
 */
describe('template app migrations + nextDocNo (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

  beforeAll(async () => {
    postgres = await startPostgres();

    // "A test app applies its migration": use the repository's own deploy path
    // (scripts/prisma-loop.mjs), the same command CI and containers run.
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

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  it('applies the migration and creates the six common tables', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    // `_prisma_migrations` is Prisma's own bookkeeping table, not one of the
    // six shared tables of docs/design/03-common-tables.md.
    const tables = rows
      .map((row) => row['table_name'])
      .filter((name) => name !== '_prisma_migrations')
      .sort();
    expect(tables).toEqual([
      'audit_trail',
      'document_sequences',
      'idempotency_keys',
      'outbox_events',
      'processed_messages',
      'status_history',
    ]);
  });

  it('creates the partial index on outbox_events natively', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ indexdef: string }>>(
      `SELECT indexdef FROM pg_indexes
       WHERE tablename = 'outbox_events' AND indexdef LIKE '%WHERE%'`,
    );
    const defs = rows.map((row) => row['indexdef']).join('\n');
    expect(defs).toContain('occurred_at');
    expect(defs).toContain('published_at IS NULL');
  });

  it('gives 20 concurrent callers exactly the numbers 1 to 20', async () => {
    const values = await Promise.all(
      Array.from({ length: 20 }, () => nextDocNo(prisma, 'INV', 2026)),
    );

    expect(values.sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    // Exactly one sequence row, advanced to 20.
    const state = await prisma.$queryRawUnsafe<Array<{ next_value: bigint }>>(
      `SELECT next_value FROM document_sequences
       WHERE scope = $1 AND period = $2`,
      'INV',
      2026,
    );
    expect(state).toHaveLength(1);
    expect(state[0]['next_value']).toBe(20n);
  });

  it('starts a new scope and a new period at 1', async () => {
    expect(await nextDocNo(prisma, 'PO', 2026)).toBe(1);
    expect(await nextDocNo(prisma, 'INV', 2027)).toBe(1);
  });

  it('leaves no gap when the allocating transaction rolls back', async () => {
    // Current next value for (INV, 2026) is 21 after the 20 allocations above.
    let allocated = 0;
    await expect(
      prisma.$transaction(async (tx) => {
        allocated = await nextDocNo(tx as unknown as PrismaService, 'INV', 2026);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(allocated).toBe(21);

    // The rollback undid the upsert, so the same number is issued again.
    expect(await nextDocNo(prisma, 'INV', 2026)).toBe(21);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });
});
