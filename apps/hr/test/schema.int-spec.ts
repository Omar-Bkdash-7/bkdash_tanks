import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WorkersService } from '../src/workers/workers.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.1 verification of docs/tasks/m5.md: the hr migration applies to an empty
 * database, the exclusion constraint refuses an overlapping rate period, and a
 * rate change lands in `audit_trail`.
 */
describe('hr schema (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let workers: WorkersService;
  let postgres: StartedPostgres;
  const actorId = randomUUID();

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'hr'],
      {
        cwd: repoRoot,
        env: { ...process.env, HR_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    workers = new WorkersService(prisma);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function createWorker(code: string): Promise<string> {
    const created = await workers.create({
      code,
      fullName: `Worker ${code}`,
      payType: 'DAILY',
      payCurrency: 'SYP',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error(`worker ${code} was refused: ${created.reason}`);
    }
    return created.worker.workerId;
  }

  it('creates the hr tables and the shared structural ones', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tables = rows.map((row) => row.table_name);
    for (const table of [
      'workers',
      'worker_rates',
      'attendance_records',
      'wage_adjustments',
      'payroll_periods',
      'payroll_items',
      'outbox_events',
      'document_sequences',
      'status_history',
      'audit_trail',
      'idempotency_keys',
    ]) {
      expect(tables).toContain(table);
    }
  });

  it('refuses an overlapping rate period in the database', async () => {
    const workerId = await createWorker('W-OVERLAP');

    await prisma.workerRate.create({
      data: {
        workerId,
        rate: '100',
        currency: 'SYP',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: new Date('2026-01-31T00:00:00.000Z'),
      },
    });

    // One shared day (the 31st): the exclusion constraint's job.
    await expect(
      prisma.workerRate.create({
        data: {
          workerId,
          rate: '120',
          currency: 'SYP',
          effectiveFrom: new Date('2026-01-31T00:00:00.000Z'),
          effectiveTo: new Date('2026-02-28T00:00:00.000Z'),
        },
      }),
    ).rejects.toThrow(/worker_rates_no_overlap/);

    // The next day is a new period, not an overlap.
    const adjacent = await prisma.workerRate.create({
      data: {
        workerId,
        rate: '120',
        currency: 'SYP',
        effectiveFrom: new Date('2026-02-01T00:00:00.000Z'),
        effectiveTo: new Date('2026-02-28T00:00:00.000Z'),
      },
    });
    expect(adjacent.rate.toString()).toBe('120');
  });

  it('refuses an open-ended rate followed by a later one', async () => {
    const workerId = await createWorker('W-OPEN');
    const first = await workers.addRate({
      workerId,
      rate: '90',
      currency: 'SYP',
      effectiveFrom: '2026-03-01',
      actor: { userId: actorId },
    });
    expect(first.ok).toBe(true);

    const later = await workers.addRate({
      workerId,
      rate: '95',
      currency: 'SYP',
      effectiveFrom: '2026-04-01',
      actor: { userId: actorId },
    });
    expect(later).toEqual({ ok: false, reason: 'duplicate_period' });
    await expect(
      prisma.workerRate.count({ where: { workerId } }),
    ).resolves.toBe(1);
  });

  it('records a rate change in the audit trail', async () => {
    const workerId = await createWorker('W-AUDIT');

    const added = await workers.addRate({
      workerId,
      rate: '100',
      currency: 'SYP',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-01-31',
      actor: { userId: actorId },
    });
    expect(added.ok).toBe(true);

    const raised = await workers.addRate({
      workerId,
      rate: '130',
      currency: 'SYP',
      effectiveFrom: '2026-02-01',
      actor: { userId: actorId },
    });
    expect(raised.ok).toBe(true);

    const trail = await prisma.auditTrail.findMany({
      where: { entityType: 'Worker', entityId: workerId },
      orderBy: { createdAt: 'asc' },
    });
    // The create (pay terms) plus two rate adds.
    expect(trail).toHaveLength(3);

    const last = trail[2];
    expect(last.action).toBe('UPDATE');
    expect(last.actorId).toBe(actorId);
    expect(last.changes).toMatchObject({
      rate: ['100', '130'],
      rateCurrency: ['SYP', 'SYP'],
      rateEffectiveFrom: ['2026-01-01', '2026-02-01'],
    });
  });

  it('audits a pay-currency change and leaves other edits out', async () => {
    const workerId = await createWorker('W-PAY');

    const renamed = await workers.update({
      workerId,
      fullName: 'Renamed worker',
      actor: { userId: actorId },
    });
    expect(renamed.ok).toBe(true);

    const paidInUsd = await workers.update({
      workerId,
      payCurrency: 'USD',
      actor: { userId: actorId },
    });
    expect(paidInUsd.ok).toBe(true);

    const trail = await prisma.auditTrail.findMany({
      where: { entityType: 'Worker', entityId: workerId },
      orderBy: { createdAt: 'asc' },
    });
    // The CREATE and the currency change; the rename is not a pay change.
    expect(trail.map((row) => row.action)).toEqual(['CREATE', 'UPDATE']);
    expect(trail[1].changes).toMatchObject({ payCurrency: ['SYP', 'USD'] });
  });

  it('refuses a duplicate worker code as a typed answer', async () => {
    await createWorker('W-DUP');
    const again = await workers.create({
      code: 'W-DUP',
      fullName: 'Another',
      payType: 'MONTHLY',
      payCurrency: 'SYP',
      actor: { userId: actorId },
    });
    expect(again).toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('returns get, list and the rate history', async () => {
    const workerId = await createWorker('W-READ');
    await workers.addRate({
      workerId,
      rate: '100',
      currency: 'SYP',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-01-31',
      actor: { userId: actorId },
    });

    const got = await workers.get({ workerId });
    expect(got.ok && got.worker.code).toBe('W-READ');

    const listed = await workers.list({ search: 'W-READ', limit: 50, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.workers[0].workerId).toBe(workerId);

    const rates = await workers.listRates({ workerId });
    expect(rates.ok && rates.rates).toHaveLength(1);
    if (rates.ok) {
      expect(rates.rates[0]).toMatchObject({
        rate: '100',
        currency: 'SYP',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-01-31',
      });
    }
  });
});
