import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AdjustmentsService } from '../src/adjustments/adjustments.service.js';
import { AttendanceService } from '../src/attendance/attendance.service.js';
import { PayrollService } from '../src/payroll/payroll.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WorkersService } from '../src/workers/workers.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.3 verification of docs/tasks/m5.md: a period moves DRAFT → CALCULATED and
 * its items are a snapshot; an advance larger than the net is recovered in part
 * and carried; a worker paid in the secondary currency needs its rate.
 */
describe('payroll calculation (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let payroll: PayrollService;
  let workers: WorkersService;
  let attendance: AttendanceService;
  let adjustments: AdjustmentsService;
  let postgres: StartedPostgres;
  const actorId = randomUUID();
  const actor = { userId: actorId };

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
    adjustments = new AdjustmentsService(prisma, new OutboxService());
    payroll = new PayrollService(prisma, {
      baseCurrency: 'SYP',
      overtimeCoefficient: 1.5,
    });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function createWorker(
    code: string,
    payType: 'DAILY' | 'MONTHLY',
    currency: string,
    rate: string,
  ): Promise<string> {
    const created = await workers.create({
      code,
      fullName: `Worker ${code}`,
      payType,
      payCurrency: currency,
      actor,
    });
    if (!created.ok) {
      throw new Error(`worker ${code} was refused: ${created.reason}`);
    }
    // In force for every period these tests use.
    const added = await workers.addRate({
      workerId: created.worker.workerId,
      rate,
      currency,
      effectiveFrom: '2026-01-01',
      actor,
    });
    if (!added.ok) {
      throw new Error(`rate was refused: ${added.reason}`);
    }
    return created.worker.workerId;
  }

  async function createPeriod(
    name: string,
    startDate: string,
    endDate: string,
  ): Promise<string> {
    const created = await payroll.create({ name, startDate, endDate, actor });
    if (!created.ok) {
      throw new Error(`period was refused: ${created.reason}`);
    }
    return created.period.periodId;
  }

  async function itemFor(periodId: string, workerId: string) {
    const got = await payroll.get({ periodId });
    if (!got.ok) {
      throw new Error(`period unreadable: ${got.reason}`);
    }
    const item = got.items.find((row) => row.workerId === workerId);
    if (item === undefined) {
      throw new Error('worker has no payroll item');
    }
    return item;
  }

  it('calculates a daily worker and carries what the advance could not take', async () => {
    const workerId = await createWorker('P-DAILY', 'DAILY', 'SYP', '100');

    for (const [workDate, status] of [
      ['2026-12-01', 'PRESENT'],
      ['2026-12-02', 'PRESENT'],
      ['2026-12-03', 'HALF_DAY'],
      ['2026-12-04', 'PAID_LEAVE'],
      ['2026-12-05', 'ABSENT'],
    ] as const) {
      const recorded = await attendance.record({
        workerId,
        workDate,
        status,
        actor,
      });
      expect(recorded.ok).toBe(true);
    }

    const bonus = await adjustments.create({
      workerId,
      kind: 'BONUS',
      amount: '100',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-12-10',
      actor,
    });
    expect(bonus.ok).toBe(true);

    const advance = await adjustments.create({
      workerId,
      kind: 'ADVANCE',
      amount: '500',
      currency: 'SYP',
      fxRate: '1',
      businessDate: '2026-12-01',
      actor,
    });
    if (!advance.ok) {
      throw new Error('advance was refused');
    }

    const periodId = await createPeriod('2026-12', '2026-12-01', '2026-12-31');
    const calculated = await payroll.calculate({
      periodId,
      fxRates: {},
      actor,
    });
    expect(calculated.ok).toBe(true);
    if (calculated.ok) {
      expect(calculated.period.status).toBe('CALCULATED');
      expect(calculated.totalNetBase).toBe('0.00');
    }

    // 2 + 0.5 + 1 = 3.5 paid days × 100 = 350, plus a 100 bonus; the 500
    // advance takes all 450 the net can absorb.
    const item = await itemFor(periodId, workerId);
    expect(item).toMatchObject({
      payType: 'DAILY',
      rate: '100',
      daysWorked: '3.5',
      grossAmount: '350',
      bonusAmount: '100',
      deductionAmount: '0',
      advanceRecovered: '450',
      netAmount: '0',
      netBase: '0',
      status: 'PENDING',
    });

    const row = await prisma.wageAdjustment.findUniqueOrThrow({
      where: { id: advance.adjustment.adjustmentId },
    });
    expect(row.status).toBe('ACTIVE');
    expect(row.recoveredAmount.toString()).toBe('450');
    expect(row.payrollItemId).toBe(item.itemId);

    // A calculated period is frozen: running it again would recover twice.
    await expect(
      payroll.calculate({ periodId, fxRates: {}, actor }),
    ).resolves.toEqual({ ok: false, reason: 'not_draft' });
  });

  it('recovers the rest in the next period and marks the advance APPLIED', async () => {
    const worker = await prisma.worker.findUniqueOrThrow({
      where: { code: 'P-DAILY' },
    });
    for (let day = 1; day <= 5; day += 1) {
      const recorded = await attendance.record({
        workerId: worker.id,
        workDate: `2027-01-0${day}`,
        status: 'PRESENT',
        actor,
      });
      expect(recorded.ok).toBe(true);
    }

    const periodId = await createPeriod('2027-01', '2027-01-01', '2027-01-31');
    const calculated = await payroll.calculate({ periodId, fxRates: {}, actor });
    expect(calculated.ok).toBe(true);

    // 5 days × 100 = 500, minus the 50 the advance still needed.
    const item = await itemFor(periodId, worker.id);
    expect(item).toMatchObject({
      grossAmount: '500',
      advanceRecovered: '50',
      netAmount: '450',
      netBase: '450',
    });

    const advance = await prisma.wageAdjustment.findFirstOrThrow({
      where: { workerId: worker.id, kind: 'ADVANCE' },
    });
    expect(advance.status).toBe('APPLIED');
    expect(advance.recoveredAmount.toString()).toBe('500');
  });

  it('pays a monthly worker in the secondary currency with the supplied rate', async () => {
    const workerId = await createWorker('P-MONTHLY', 'MONTHLY', 'USD', '300');
    for (const workDate of ['2027-02-01', '2027-02-02']) {
      const recorded = await attendance.record({
        workerId,
        workDate,
        status: 'ABSENT',
        actor,
      });
      expect(recorded.ok).toBe(true);
    }

    const periodId = await createPeriod('2027-02', '2027-02-01', '2027-02-28');
    const calculated = await payroll.calculate({
      periodId,
      fxRates: { USD: '15000' },
      actor,
    });
    expect(calculated.ok).toBe(true);

    // 300 − (300 / 28) × 2 = 278.57 USD; × 15000 = 4 178 571.43 SYP.
    const item = await itemFor(periodId, workerId);
    expect(item).toMatchObject({
      payType: 'MONTHLY',
      currency: 'USD',
      rate: '300',
      fxRate: '15000',
      daysWorked: '26',
      grossAmount: '278.57',
      netAmount: '278.57',
      netBase: '4178571.43',
    });
  });

  it('refuses the run when a currency has no supplied rate', async () => {
    const periodId = await createPeriod('2027-03', '2027-03-01', '2027-03-31');
    await expect(
      payroll.calculate({ periodId, fxRates: {}, actor }),
    ).resolves.toEqual({ ok: false, reason: 'missing_fx_rate' });

    // Nothing was written and the period is still DRAFT.
    const period = await prisma.payrollPeriod.findUniqueOrThrow({
      where: { id: periodId },
    });
    expect(period.status).toBe('DRAFT');
    await expect(
      prisma.payrollItem.count({ where: { periodId } }),
    ).resolves.toBe(0);
  });

  it('refuses a duplicate period as a typed answer', async () => {
    const again = await payroll.create({
      name: '2027-01 again',
      startDate: '2027-01-01',
      endDate: '2027-01-31',
      actor,
    });
    expect(again).toEqual({ ok: false, reason: 'duplicate_period' });

    const reversed = await payroll.create({
      name: 'backwards',
      startDate: '2027-05-31',
      endDate: '2027-05-01',
      actor,
    });
    expect(reversed).toEqual({ ok: false, reason: 'invalid_range' });
  });
});
