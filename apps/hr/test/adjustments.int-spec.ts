import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
} from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { AdjustmentsService } from '../src/adjustments/adjustments.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.2 verification of docs/tasks/m5.md: an advance publishes
 * `hr.advance.paid.v1` exactly once, and voiding an advance a payroll already
 * applied is refused.
 */
describe('wage adjustments (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adjustments: AdjustmentsService;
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
    adjustments = new AdjustmentsService(prisma, new OutboxService());
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function createWorker(code: string): Promise<string> {
    const worker = await prisma.worker.create({
      data: {
        code,
        fullName: `Worker ${code}`,
        payType: 'DAILY',
        payCurrency: 'SYP',
        createdBy: actorId,
      },
    });
    return worker.id;
  }

  it('publishes hr.advance.paid.v1 once when an advance is recorded', async () => {
    const workerId = await createWorker('ADV-ONE');

    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '50000',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-10',
      method: 'CASH',
      actor: { userId: actorId },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.adjustment).toMatchObject({
      kind: 'ADVANCE',
      amount: '50000',
      currency: 'SYP',
      status: 'ACTIVE',
      method: 'CASH',
      accountId: null,
    });

    const events = await prisma.outboxEvent.findMany({
      where: { type: HR_ADVANCE_PAID_EVENT },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      aggregateType: 'WageAdjustment',
      aggregateId: created.adjustment.adjustmentId,
      version: 1,
    });
    expect(events[0].payload).toMatchObject({
      adjustmentId: created.adjustment.adjustmentId,
      workerId,
      workerName: 'Worker ADV-ONE',
      amount: '50000',
      currency: 'SYP',
      fxRate: '1',
      accountId: null,
      businessDate: '2026-11-10',
    });

    // Each advance is one event; a second advance adds its own row and no more.
    await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '1000',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-11',
      actor: { userId: actorId },
    });
    await expect(
      prisma.outboxEvent.count({ where: { type: HR_ADVANCE_PAID_EVENT } }),
    ).resolves.toBe(2);
  });

  it('publishes nothing for a deduction or a bonus', async () => {
    const workerId = await createWorker('ADJ-NOEVENT');
    const before = await prisma.outboxEvent.count();

    for (const kind of ['DEDUCTION', 'BONUS'] as const) {
      const created = await adjustments.create({
        workerId,
        kind,
        amount: '100',
        currency: 'SYP',
        fxRate: '1',
        businessDate: '2026-11-12',
        reason: 'test',
        actor: { userId: actorId },
      });
      expect(created.ok).toBe(true);
    }

    await expect(prisma.outboxEvent.count()).resolves.toBe(before);
  });

  it('voids an active adjustment and audits it', async () => {
    const workerId = await createWorker('ADJ-VOID');
    const created = await adjustments.create({
      workerId,
      kind: 'DEDUCTION',
      amount: '250',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-13',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }

    const voided = await adjustments.void({
      adjustmentId: created.adjustment.adjustmentId,
      reason: 'recorded twice',
      actor: { userId: actorId },
    });
    expect(voided.ok).toBe(true);
    if (voided.ok) {
      expect(voided.adjustment).toMatchObject({
        status: 'VOIDED',
        voidedBy: actorId,
        voidReason: 'recorded twice',
      });
    }

    await expect(
      adjustments.void({
        adjustmentId: created.adjustment.adjustmentId,
        reason: 'again',
        actor: { userId: actorId },
      }),
    ).resolves.toEqual({ ok: false, reason: 'already_voided' });

    const trail = await prisma.auditTrail.findMany({
      where: {
        entityType: 'WageAdjustment',
        entityId: created.adjustment.adjustmentId,
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(trail.map((row) => row.action)).toEqual(['CREATE', 'UPDATE']);
    expect(trail[1].changes).toMatchObject({ status: ['ACTIVE', 'VOIDED'] });
  });

  it('cancels the paid event of an advance voided before it was published', async () => {
    const workerId = await createWorker('ADV-CANCEL');
    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '400',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-16',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }
    const adjustmentId = created.adjustment.adjustmentId;

    // Still pending: finance has not heard about it yet.
    await expect(
      prisma.outboxEvent.count({
        where: { aggregateId: adjustmentId, publishedAt: null },
      }),
    ).resolves.toBe(1);

    const voided = await adjustments.void({
      adjustmentId,
      reason: 'wrong worker',
      actor: { userId: actorId },
    });
    expect(voided.ok).toBe(true);

    // Nothing left to publish, and no reversal: the money never moved.
    await expect(
      prisma.outboxEvent.count({ where: { aggregateId: adjustmentId } }),
    ).resolves.toBe(0);
  });

  it('publishes hr.advance.voided.v1 when the paid event already went out', async () => {
    const workerId = await createWorker('ADV-REVERSE');
    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '600',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-17',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }
    const adjustmentId = created.adjustment.adjustmentId;

    // The broker took the paid event: finance now holds the money out.
    await prisma.outboxEvent.updateMany({
      where: { type: HR_ADVANCE_PAID_EVENT, aggregateId: adjustmentId },
      data: { publishedAt: new Date() },
    });

    const voided = await adjustments.void({
      adjustmentId,
      reason: 'paid twice',
      actor: { userId: actorId },
    });
    expect(voided.ok).toBe(true);

    const rows = await prisma.outboxEvent.findMany({
      where: { aggregateId: adjustmentId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(rows.map((row) => row.type)).toEqual([
      HR_ADVANCE_PAID_EVENT,
      HR_ADVANCE_VOIDED_EVENT,
    ]);
    expect(rows[1].payload).toEqual({ adjustmentId });
    expect(rows[1].aggregateType).toBe('WageAdjustment');
  });

  it('refuses to void an advance a payroll already applied', async () => {
    const workerId = await createWorker('ADJ-APPLIED');
    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '3000',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-14',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }

    const period = await prisma.payrollPeriod.create({
      data: {
        docNo: 'PRL-2026-000001',
        name: '2026-11',
        startDate: new Date('2026-11-01T00:00:00.000Z'),
        endDate: new Date('2026-11-30T00:00:00.000Z'),
        createdBy: actorId,
      },
    });
    const item = await prisma.payrollItem.create({
      data: {
        periodId: period.id,
        workerId,
        payType: 'DAILY',
        rate: '100',
        currency: 'SYP',
        fxRate: '1',
        daysWorked: '30',
        grossAmount: '3000',
        advanceRecovered: '3000',
        netAmount: '0',
        netBase: '0',
      },
    });
    await prisma.wageAdjustment.update({
      where: { id: created.adjustment.adjustmentId },
      data: { status: 'APPLIED', payrollItemId: item.id },
    });

    await expect(
      adjustments.void({
        adjustmentId: created.adjustment.adjustmentId,
        reason: 'too late',
        actor: { userId: actorId },
      }),
    ).resolves.toEqual({ ok: false, reason: 'already_applied' });

    await expect(
      prisma.wageAdjustment.findUniqueOrThrow({
        where: { id: created.adjustment.adjustmentId },
      }),
    ).resolves.toMatchObject({ status: 'APPLIED', voidedAt: null });
  });

  it('refuses to void an advance a payroll partly recovered', async () => {
    const workerId = await createWorker('ADJ-PARTIAL');
    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '1000',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-16',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }
    const adjustmentId = created.adjustment.adjustmentId;

    // What M5.3 leaves behind after recovering part of the advance: the row is
    // still ACTIVE, with 400 of its 1000 already withheld from a payslip.
    await prisma.wageAdjustment.update({
      where: { id: adjustmentId },
      data: { recoveredAmount: '400', status: 'ACTIVE' },
    });

    await expect(
      adjustments.void({
        adjustmentId,
        reason: 'typo in the amount',
        actor: { userId: actorId },
      }),
    ).resolves.toEqual({ ok: false, reason: 'partially_recovered' });

    const row = await prisma.wageAdjustment.findUniqueOrThrow({
      where: { id: adjustmentId },
    });
    expect(row.status).toBe('ACTIVE');
    expect(row.voidedAt).toBeNull();
    expect(row.recoveredAmount.toString()).toBe('400');

    // Nothing was settled behind finance's back: the paid event stands and no
    // voided event was written.
    await expect(
      prisma.outboxEvent.count({
        where: { type: HR_ADVANCE_PAID_EVENT, aggregateId: adjustmentId },
      }),
    ).resolves.toBe(1);
    await expect(
      prisma.outboxEvent.count({
        where: { type: HR_ADVANCE_VOIDED_EVENT, aggregateId: adjustmentId },
      }),
    ).resolves.toBe(0);
  });

  it('loses the claim when a payroll recovers the advance during the void', async () => {
    const workerId = await createWorker('ADJ-RACE');
    const created = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '1000',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-11-17',
      actor: { userId: actorId },
    });
    if (!created.ok) {
      throw new Error('adjustment refused');
    }
    const adjustmentId = created.adjustment.adjustmentId;

    // The race, made deterministic: another transaction holds the advance's row
    // with `recovered_amount = 1` uncommitted, exactly where a payroll would be
    // when it recovers the advance. The void must block on its conditional
    // claim, and lose it once that recovery commits.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const holder = prisma.$transaction(async (tx) => {
      await tx.wageAdjustment.update({
        where: { id: adjustmentId },
        data: { recoveredAmount: '1' },
      });
      locked();
      await gate;
    });

    await lockHeld;
    const voiding = adjustments.void({
      adjustmentId,
      reason: 'raced by a payroll',
      actor: { userId: actorId },
    });
    // Give the claim time to reach the row lock before the recovery commits.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await holder;

    await expect(voiding).resolves.toEqual({
      ok: false,
      reason: 'partially_recovered',
    });
    await expect(
      prisma.wageAdjustment.findUniqueOrThrow({ where: { id: adjustmentId } }),
    ).resolves.toMatchObject({ status: 'ACTIVE', voidedAt: null });
  });

  it('refuses an unknown worker and lists by status', async () => {
    await expect(
      adjustments.create({
        workerId: randomUUID(),
        kind: 'BONUS',
        amount: '10',
        currency: 'SYP',
        fxRate: '1',
        businessDate: '2026-11-15',
        actor: { userId: actorId },
      }),
    ).resolves.toEqual({ ok: false, reason: 'unknown_worker' });

    const active = await adjustments.list({
      status: 'ACTIVE',
      limit: 100,
      offset: 0,
    });
    expect(active.total).toBeGreaterThan(0);
    expect(active.adjustments.every((row) => row.status === 'ACTIVE')).toBe(
      true,
    );
  });
});
