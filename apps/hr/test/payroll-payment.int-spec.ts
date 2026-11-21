import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HR_WAGE_PAID_EVENT } from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AttendanceService } from '../src/attendance/attendance.service.js';
import { PayrollService } from '../src/payroll/payroll.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WorkersService } from '../src/workers/workers.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.4 verification of docs/tasks/m5.md: an item paid twice publishes one
 * event, an approved period refuses changes to its items, and paying every item
 * closes the period as PAID.
 */
describe('payroll approval and payment (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let payroll: PayrollService;
  let workers: WorkersService;
  let attendance: AttendanceService;
  let postgres: StartedPostgres;
  const actorId = randomUUID();
  const actor = { userId: actorId };
  const paidOn = new Date('2026-12-31T09:00:00.000Z');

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
    attendance = new AttendanceService(prisma);
    payroll = new PayrollService(prisma, {
      baseCurrency: 'SYP',
      overtimeCoefficient: 1.5,
      outbox: new OutboxService(),
      now: () => paidOn,
    });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function createWorker(
    code: string,
    workDates: string[] = ['2026-12-01', '2026-12-02'],
  ): Promise<string> {
    const created = await workers.create({
      code,
      fullName: `Worker ${code}`,
      payType: 'DAILY',
      payCurrency: 'SYP',
      actor,
    });
    if (!created.ok) {
      throw new Error(`worker ${code} was refused`);
    }
    const workerId = created.worker.workerId;
    await workers.addRate({
      workerId,
      rate: '100',
      currency: 'SYP',
      effectiveFrom: '2026-01-01',
      actor,
    });
    for (const workDate of workDates) {
      await attendance.record({ workerId, workDate, status: 'PRESENT', actor });
    }
    return workerId;
  }

  async function calculatedPeriod(
    name: string,
    startDate: string,
    endDate: string,
  ): Promise<string> {
    const created = await payroll.create({ name, startDate, endDate, actor });
    if (!created.ok) {
      throw new Error(`period was refused: ${created.reason}`);
    }
    const calculated = await payroll.calculate({
      periodId: created.period.periodId,
      fxRates: {},
      actor,
    });
    if (!calculated.ok) {
      throw new Error(`calculate was refused: ${calculated.reason}`);
    }
    return created.period.periodId;
  }

  it('approves a calculated period and freezes it', async () => {
    await createWorker('PAY-A');
    const periodId = await calculatedPeriod(
      '2026-12',
      '2026-12-01',
      '2026-12-31',
    );

    const approved = await payroll.approve({ periodId, actor });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.period).toMatchObject({ status: 'APPROVED', version: 2 });
      expect(approved.period.confirmedAt).not.toBeNull();
    }

    // The snapshot is frozen: a period that is no longer DRAFT cannot be
    // recalculated, so no item can change after approval.
    await expect(
      payroll.calculate({ periodId, fxRates: {}, actor }),
    ).resolves.toEqual({ ok: false, reason: 'not_draft' });

    await expect(payroll.approve({ periodId, actor })).resolves.toEqual({
      ok: false,
      reason: 'not_calculated',
    });
  });

  it('publishes hr.wage.paid.v1 once and closes the period when all items are paid', async () => {
    // Both are paid for the January period in the test, so their attendance
    // falls inside it: two present days each at 100.
    const january = ['2027-01-01', '2027-01-02'];
    const first = await createWorker('PAY-B1', january);
    // A second worker so the period has more than one item to pay.
    await createWorker('PAY-B2', january);
    const periodId = await calculatedPeriod(
      '2027-01',
      '2027-01-01',
      '2027-01-31',
    );

    // Paying before approval is refused.
    const got = await payroll.get({ periodId });
    if (!got.ok) {
      throw new Error('period unreadable');
    }
    const itemIds = new Map(got.items.map((item) => [item.workerId, item.itemId]));
    const early = await payroll.payItem({
      itemId: itemIds.get(first) as string,
      method: 'CASH',
      actor,
    });
    expect(early).toEqual({ ok: false, reason: 'not_approved' });

    await payroll.approve({ periodId, actor });

    const before = await prisma.outboxEvent.count({
      where: { type: HR_WAGE_PAID_EVENT },
    });

    const paid = await payroll.payItem({
      itemId: itemIds.get(first) as string,
      method: 'BANK_TRANSFER',
      accountId: randomUUID(),
      reference: 'TRX-1',
      businessDate: '2027-02-01',
      actor,
    });
    expect(paid.ok).toBe(true);
    if (paid.ok) {
      expect(paid.item).toMatchObject({ status: 'PAID' });
      // One item paid of two: the period stays open.
      expect(paid.period.status).toBe('APPROVED');
    }

    // The same item again: refused, and no second event.
    await expect(
      payroll.payItem({
        itemId: itemIds.get(first) as string,
        method: 'CASH',
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'already_paid' });

    const eventsAfterFirst = await prisma.outboxEvent.findMany({
      where: { type: HR_WAGE_PAID_EVENT },
    });
    expect(eventsAfterFirst).toHaveLength(before + 1);
    expect(eventsAfterFirst[0].payload).toMatchObject({
      payrollItemId: itemIds.get(first),
      workerName: 'Worker PAY-B1',
      netAmount: '200',
      currency: 'SYP',
      fxRate: '1',
      periodName: '2027-01',
      businessDate: '2027-02-01',
    });
    expect(eventsAfterFirst[0].aggregateType).toBe('PayrollItem');

    // Pay every remaining item; the last one closes the period.
    let last: Awaited<ReturnType<typeof payroll.payItem>> | undefined;
    for (const [workerId, itemId] of itemIds) {
      if (workerId === first) {
        continue;
      }
      last = await payroll.payItem({ itemId, method: 'CASH', actor });
      expect(last.ok).toBe(true);
    }
    if (last === undefined || !last.ok) {
      throw new Error('an item was not paid');
    }
    expect(last.period.status).toBe('PAID');
    expect(last.period.paidAt).toBe(paidOn.toISOString());

    // One payment, one event: exactly as many as items paid.
    await expect(
      prisma.outboxEvent.count({ where: { type: HR_WAGE_PAID_EVENT } }),
    ).resolves.toBe(before + itemIds.size);

    // A paid period cannot be cancelled.
    await expect(
      payroll.cancel({ periodId, reason: 'too late', actor }),
    ).resolves.toEqual({ ok: false, reason: 'already_paid' });
  });

  it('cancels an unpaid period but not one with a paid item', async () => {
    const workerId = await createWorker('PAY-C');
    const periodId = await calculatedPeriod(
      '2027-02',
      '2027-02-01',
      '2027-02-28',
    );
    await payroll.approve({ periodId, actor });

    const got = await payroll.get({ periodId });
    if (!got.ok) {
      throw new Error('period unreadable');
    }
    const item = got.items.find((row) => row.workerId === workerId);
    if (item === undefined) {
      throw new Error('item missing');
    }

    await payroll.payItem({ itemId: item.itemId, method: 'CASH', actor });
    await expect(
      payroll.cancel({ periodId, reason: 'already paid', actor }),
    ).resolves.toEqual({ ok: false, reason: 'already_paid' });

    const open = await calculatedPeriod('2027-03', '2027-03-01', '2027-03-31');
    const cancelled = await payroll.cancel({
      periodId: open,
      reason: 'wrong month',
      actor,
    });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.period).toMatchObject({ status: 'CANCELLED', version: 2 });
    }

    await expect(
      payroll.cancel({ periodId: open, reason: 'again', actor }),
    ).resolves.toEqual({ ok: false, reason: 'already_cancelled' });
  });
});
