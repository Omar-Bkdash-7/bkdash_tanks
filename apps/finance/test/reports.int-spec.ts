import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  HR_WAGE_PAID_EVENT,
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AccountsService } from '../src/accounts/accounts.service.js';
import { CategoriesService } from '../src/categories/categories.service.js';
import {
  FINANCE_INVENTORY_DLQ,
  FINANCE_INVENTORY_QUEUE,
  FinanceEventsConsumer,
} from '../src/events/finance-events.consumer.js';
import { ExpensesService } from '../src/expenses/expenses.service.js';
import { METRIC_KEYS } from '../src/metrics/metrics.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ReportsService } from '../src/reports/reports.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

class TestConsumer extends FinanceEventsConsumer {
  applyEnvelope(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' };
const DECEMBER = { from: '2026-12-01', to: '2026-12-31' };

/**
 * M5.9.1 verification of docs/tasks/m5.md: the four period reports match a
 * hand calculation for a test period, and a reversed run and a voided fuel log
 * take their cost back out of it.
 *
 * The data is entered the way production enters it — the events of the other
 * services, not rows written into the projections — so the numbers below are
 * the numbers the reports would show in the cluster.
 */
describe('finance reports (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let consumer: TestConsumer;
  let reports: ReportsService;
  let expenses: ExpensesService;
  let postgres: StartedPostgres;
  const actor = { userId: randomUUID() };
  const state: { accountId: string; usdAccountId: string; categoryId: string } =
    { accountId: '', usdAccountId: '', categoryId: '' };
  // The month's documents, shared by the tests below.
  const tankId = randomUUID();
  const lidId = randomUUID();
  const runId = randomUUID();
  const fuelUsageId = randomUUID();

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'finance'],
      {
        cwd: repoRoot,
        env: { ...process.env, FINANCE_DATABASE_URL: postgres.url },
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
    reports = new ReportsService(prisma, { baseCurrency: 'SYP' });
    expenses = new ExpensesService(prisma);
    consumer = new TestConsumer({} as never, {
      client: prisma,
      queue: FINANCE_INVENTORY_QUEUE,
      dlq: FINANCE_INVENTORY_DLQ,
      baseCurrency: 'SYP',
    });

    const accounts = new AccountsService(prisma);
    const cash = await accounts.create({
      code: 'CASH-SYP',
      name: 'Cash SYP',
      type: 'CASH',
      currency: 'SYP',
      openingBalance: '100000',
      openingDate: '2026-01-01',
      isDefault: true,
      actor,
    });
    if (!cash.ok) throw new Error('account refused');
    state.accountId = cash.account.accountId;

    const bank = await accounts.create({
      code: 'BANK-USD',
      name: 'Bank USD',
      type: 'BANK',
      currency: 'USD',
      openingBalance: '0',
      openingDate: '2026-01-01',
      isDefault: true,
      actor,
    });
    if (!bank.ok) throw new Error('account refused');
    state.usdAccountId = bank.account.accountId;

    const category = await new CategoriesService(prisma).create({
      code: 'RENT',
      name: 'Rent',
      sortOrder: 10,
      actor,
    });
    if (!category.ok) throw new Error('category refused');
    state.categoryId = category.category.categoryId;

    await seedNovember();
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  /** November's documents: sales, one expense, one wage, a run and fuel. */
  async function seedNovember(): Promise<void> {
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: SALES_INVOICE_CONFIRMED_EVENT,
        version: 1,
        producer: 'sales',
        occurredAt: '2026-11-05T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          invoiceId: randomUUID(),
          invoiceNo: 'INV-1',
          orderId: null,
          customerId: randomUUID(),
          currency: 'SYP',
          fxRate: '1',
          businessDate: '2026-11-05',
          total: '1000000',
          totalBase: '1000000',
          cogsBase: '600000',
        },
      }),
    );

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: SALES_RETURN_CONFIRMED_EVENT,
        version: 1,
        producer: 'sales',
        occurredAt: '2026-11-06T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          returnId: randomUUID(),
          returnNo: 'RET-1',
          invoiceId: randomUUID(),
          customerId: randomUUID(),
          currency: 'SYP',
          businessDate: '2026-11-06',
          totalBase: '100000',
          lines: [
            {
              lineId: randomUUID(),
              invoiceLineId: randomUUID(),
              itemId: tankId,
              quantity: '2',
              condition: 'RESTOCK',
              unitCostBase: '50000',
            },
          ],
        },
      }),
    );

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: SALES_PAYMENT_RECEIVED_EVENT,
        version: 1,
        producer: 'sales',
        occurredAt: '2026-11-07T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          paymentId: randomUUID(),
          customerId: randomUUID(),
          customerName: 'Customer',
          tenderCurrency: 'SYP',
          tenderAmount: '500000',
          fxRate: '1',
          baseAmount: '500000',
          method: 'CASH',
          accountId: null,
          businessDate: '2026-11-07',
        },
      }),
    );

    const expense = await expenses.create({
      categoryId: state.categoryId,
      accountId: state.accountId,
      description: 'Workshop rent',
      amount: '200000',
      currency: 'SYP',
      fxRate: '1',
      expenseDate: '2026-11-08',
      actor,
    });
    if (!expense.ok) throw new Error(`expense refused: ${expense.reason}`);

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: HR_WAGE_PAID_EVENT,
        version: 1,
        producer: 'hr',
        occurredAt: '2026-11-30T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          payrollItemId: randomUUID(),
          workerId: randomUUID(),
          workerName: 'Worker',
          netAmount: '300000',
          currency: 'SYP',
          fxRate: '1',
          accountId: null,
          periodName: '2026-11',
          businessDate: '2026-11-30',
        },
      }),
    );

    // The run: 100 tanks and 50 lids; inventory prices its outputs.
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PRODUCTION_RUN_COMPLETED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: '2026-11-10T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          runId,
          businessDate: '2026-11-10',
          materials: [{ materialItemId: randomUUID(), actualQty: '120' }],
          outputs: [
            { itemId: tankId, goodQty: '100', rejectQty: '5', allocationWeight: '1' },
            { itemId: lidId, goodQty: '50', rejectQty: '0', allocationWeight: '1' },
          ],
          extraCostBase: '0',
        },
      }),
    );
    await consumer.applyEnvelope(runApplied(runId, '2026-11-10'));

    await consumer.applyEnvelope(fuelApplied(fuelUsageId, '2026-11-11'));
  }

  /** What inventory answers for a completed run (M2.8, M5.9.1). */
  function runApplied(id: string, businessDate: string): EventEnvelope {
    return makeEventEnvelope({
      type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
      version: 1,
      producer: 'inventory',
      occurredAt: `${businessDate}T10:00:00.000Z`,
      correlationId: randomUUID(),
      actor: {},
      data: {
        sourceType: 'PRODUCTION_RUN',
        sourceId: id,
        businessDate,
        lines: [
          {
            lineId: randomUUID(),
            itemId: randomUUID(),
            quantity: '-120',
            unitCostBase: '7500',
            valueBase: '-900000',
            type: 'PRODUCTION_CONSUME',
          },
          {
            lineId: tankId,
            itemId: tankId,
            quantity: '100',
            unitCostBase: '6000',
            valueBase: '600000',
            type: 'PRODUCTION_OUTPUT',
          },
          {
            lineId: lidId,
            itemId: lidId,
            quantity: '50',
            unitCostBase: '6000',
            valueBase: '300000',
            type: 'PRODUCTION_OUTPUT',
          },
        ],
        totalValueBase: '900000',
      },
    });
  }

  /** What inventory answers for a fuel log: 150,000 of diesel. */
  function fuelApplied(id: string, businessDate: string): EventEnvelope {
    return makeEventEnvelope({
      type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
      version: 1,
      producer: 'inventory',
      occurredAt: `${businessDate}T10:00:00.000Z`,
      correlationId: randomUUID(),
      actor: {},
      data: {
        sourceType: 'FUEL_USAGE',
        sourceId: id,
        businessDate,
        lines: [
          {
            lineId: randomUUID(),
            itemId: randomUUID(),
            quantity: '-10',
            unitCostBase: '15000',
            valueBase: '-150000',
            type: 'FUEL_CONSUMPTION',
          },
        ],
        totalValueBase: '-150000',
      },
    });
  }

  it('reports the period profit and loss as the ledger says', async () => {
    const report = await reports.profitLoss(NOVEMBER);

    expect(report).toEqual({
      ok: true,
      from: '2026-11-01',
      to: '2026-11-30',
      baseCurrency: 'SYP',
      revenue: '1000000.00',
      returns: '100000.00',
      costOfGoodsSold: '600000.00',
      grossProfit: '300000.00',
      expenses: '200000.00',
      wages: '300000.00',
      netProfit: '-200000.00',
    });
  });

  it('reports the cash flow per account and currency', async () => {
    const report = await reports.cashFlow(NOVEMBER);

    const cash = report.accounts.find((account) => account.code === 'CASH-SYP');
    expect(cash).toEqual({
      accountId: state.accountId,
      code: 'CASH-SYP',
      name: 'Cash SYP',
      type: 'CASH',
      currency: 'SYP',
      openingBalance: '100000.00',
      inflow: '500000.00',
      outflow: '-500000.00',
      net: '0.00',
      netBase: '0.00',
      closingBalance: '100000.00',
    });

    // The USD account took no money: it is still reported, at zero.
    const bank = report.accounts.find((account) => account.code === 'BANK-USD');
    expect(bank).toMatchObject({
      accountId: state.usdAccountId,
      inflow: '0.00',
      outflow: '0.00',
      net: '0.00',
      closingBalance: '0.00',
    });

    expect(report.currencies).toEqual([
      { currency: 'SYP', inflow: '500000.00', outflow: '-500000.00', net: '0.00' },
      { currency: 'USD', inflow: '0.00', outflow: '0.00', net: '0.00' },
    ]);
    expect(report.netBase).toBe('0.00');
  });

  it('reports the expenses of the period per category', async () => {
    const report = await reports.expensesByCategory(NOVEMBER);

    expect(report.rows).toEqual([
      {
        code: 'RENT',
        name: 'Rent',
        categoryId: state.categoryId,
        amountBase: '200000.00',
      },
    ]);
    expect(report.totalBase).toBe('200000.00');
  });

  it('reports the tank cost per item with fuel and wages spread by units', async () => {
    const report = await reports.tankCost(NOVEMBER);

    // 100 tanks and 50 lids: 2/3 and 1/3 of 150,000 of fuel and 300,000 of
    // wages; materials are inventory's value on each output.
    const tank = report.rows.find((row) => row.itemId === tankId);
    expect(tank).toEqual({
      itemId: tankId,
      goodUnits: '100',
      materialsBase: '600000.00',
      fuelBase: '100000.00',
      wagesBase: '200000.00',
      totalBase: '900000.00',
      unitCostBase: '9000.000000',
    });
    const lid = report.rows.find((row) => row.itemId === lidId);
    expect(lid).toEqual({
      itemId: lidId,
      goodUnits: '50',
      materialsBase: '300000.00',
      fuelBase: '50000.00',
      wagesBase: '100000.00',
      totalBase: '450000.00',
      unitCostBase: '9000.000000',
    });

    expect(report.totals).toEqual({
      goodUnits: '150',
      materialsBase: '900000.00',
      fuelBase: '150000.00',
      wagesBase: '300000.00',
      totalBase: '1350000.00',
    });
  });

  it('counts a redelivered inventory answer once', async () => {
    // A new envelope id describing the same run: the fact's own key is what
    // keeps the projection still.
    await consumer.applyEnvelope(runApplied(runId, '2026-11-10'));
    await consumer.applyEnvelope(fuelApplied(fuelUsageId, '2026-11-11'));

    const report = await reports.tankCost(NOVEMBER);
    expect(report.totals).toEqual({
      goodUnits: '150',
      materialsBase: '900000.00',
      fuelBase: '150000.00',
      wagesBase: '300000.00',
      totalBase: '1350000.00',
    });
  });

  it('takes the cost back out when the run and the fuel log are reversed', async () => {
    const otherRun = randomUUID();
    const otherFuel = randomUUID();

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PRODUCTION_RUN_COMPLETED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: '2026-12-02T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          runId: otherRun,
          businessDate: '2026-12-02',
          materials: [{ materialItemId: randomUUID(), actualQty: '12' }],
          outputs: [
            { itemId: tankId, goodQty: '10', rejectQty: '0', allocationWeight: '1' },
          ],
          extraCostBase: '0',
        },
      }),
    );
    await consumer.applyEnvelope(
      mirroredRunApplied(otherRun, '2026-12-02', false),
    );
    await consumer.applyEnvelope(fuelApplied(otherFuel, '2026-12-03'));

    const before = await reports.tankCost(DECEMBER);
    expect(before.totals.goodUnits).toBe('10');
    expect(before.totals.materialsBase).toBe('100000.00');
    expect(before.totals.fuelBase).toBe('150000.00');

    for (const [type, data] of [
      [PRODUCTION_RUN_REVERSED_EVENT, { runId: otherRun }],
      [PRODUCTION_FUEL_USAGE_VOIDED_EVENT, { usageId: otherFuel }],
    ] as const) {
      await consumer.applyEnvelope(
        makeEventEnvelope({
          type,
          version: 1,
          producer: 'production',
          occurredAt: '2026-12-04T09:00:00.000Z',
          correlationId: randomUUID(),
          actor,
          data,
        }),
      );
    }

    const after = await reports.tankCost(DECEMBER);
    expect(after.rows).toEqual([]);
    expect(after.totals).toEqual({
      goodUnits: '0',
      materialsBase: '0.00',
      fuelBase: '0.00',
      wagesBase: '0.00',
      totalBase: '0.00',
    });

    // And November is untouched: a reversal reverses its own document only.
    const november = await reports.tankCost(NOVEMBER);
    expect(november.totals.totalBase).toBe('1350000.00');
  });

  it('adds nothing when inventory mirrors its own reversal', async () => {
    const runId = randomUUID();
    const usageId = randomUUID();

    // The same three steps as above, kept apart so the journal can be read:
    // the document, its reversal and the mirrored `movements-applied` answer.
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PRODUCTION_RUN_COMPLETED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: '2026-12-10T09:00:00.000Z',
        correlationId: randomUUID(),
        actor,
        data: {
          runId,
          businessDate: '2026-12-10',
          materials: [{ materialItemId: randomUUID(), actualQty: '10' }],
          outputs: [
            { itemId: tankId, goodQty: '10', rejectQty: '0', allocationWeight: '1' },
          ],
          extraCostBase: '0',
        },
      }),
    );
    await consumer.applyEnvelope(mirroredRunApplied(runId, '2026-12-10', false));
    await consumer.applyEnvelope(fuelApplied(usageId, '2026-12-12'));

    for (const [type, data] of [
      [PRODUCTION_RUN_REVERSED_EVENT, { runId }],
      [PRODUCTION_FUEL_USAGE_VOIDED_EVENT, { usageId }],
    ] as const) {
      await consumer.applyEnvelope(
        makeEventEnvelope({
          type,
          version: 1,
          producer: 'production',
          occurredAt: '2026-12-13T09:00:00.000Z',
          correlationId: randomUUID(),
          actor,
          data,
        }),
      );
    }

    // Finance's own reversals already mirrored both facts; inventory's mirrored
    // answer describes the same documents and must insert nothing new.
    await consumer.applyEnvelope(mirroredRunApplied(runId, '2026-12-13', true));
    await consumer.applyEnvelope(mirroredFuelApplied(usageId, '2026-12-13'));

    const material = await prisma.dailyMetricFact.findMany({
      where: { metricKey: METRIC_KEYS.productionMaterialCost, sourceId: runId },
    });
    expect(material).toHaveLength(2);
    expect(material.filter((fact) => fact.reversalOfId === null)).toHaveLength(1);
    expect(material.map((fact) => fact.amount.toString()).sort()).toEqual([
      '-100000',
      '100000',
    ]);

    const fuel = await prisma.dailyMetricFact.findMany({
      where: { metricKey: METRIC_KEYS.productionFuelCost, sourceId: usageId },
    });
    expect(fuel).toHaveLength(2);
    expect(fuel.map((fact) => fact.amount.toString()).sort()).toEqual([
      '-150000',
      '150000',
    ]);

    // The December report therefore still shows nothing: the mirror added no
    // fact, and the earlier test's documents were reversed too.
    const december = await reports.tankCost(DECEMBER);
    expect(december.totals.totalBase).toBe('0.00');
  });

  /**
   * A December run's inventory answer (100,000 for ten tanks), and the answer
   * it sends when the run is reversed: every line mirrored, all of them
   * reported as a consumption, the total back to zero.
   */
  function mirroredRunApplied(
    id: string,
    businessDate: string,
    mirrored: boolean,
  ): EventEnvelope {
    const direction = mirrored ? -1 : 1;
    return makeEventEnvelope({
      type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
      version: 1,
      producer: 'inventory',
      occurredAt: `${businessDate}T10:00:00.000Z`,
      correlationId: randomUUID(),
      actor: {},
      data: {
        sourceType: 'PRODUCTION_RUN',
        sourceId: id,
        businessDate,
        lines: [
          {
            lineId: randomUUID(),
            itemId: randomUUID(),
            quantity: String(-12 * direction),
            unitCostBase: '8333.333333',
            valueBase: String(-100000 * direction),
            type: 'PRODUCTION_CONSUME',
          },
          {
            lineId: tankId,
            itemId: tankId,
            quantity: String(10 * direction),
            unitCostBase: '10000',
            valueBase: String(100000 * direction),
            type: mirrored ? 'PRODUCTION_CONSUME' : 'PRODUCTION_OUTPUT',
          },
        ],
        totalValueBase: mirrored ? '0' : '100000',
      },
    });
  }

  /** The fuel log's mirrored answer: what it took out comes back. */
  function mirroredFuelApplied(id: string, businessDate: string): EventEnvelope {
    return makeEventEnvelope({
      type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
      version: 1,
      producer: 'inventory',
      occurredAt: `${businessDate}T10:00:00.000Z`,
      correlationId: randomUUID(),
      actor: {},
      data: {
        sourceType: 'FUEL_USAGE',
        sourceId: id,
        businessDate,
        lines: [
          {
            lineId: randomUUID(),
            itemId: randomUUID(),
            quantity: '10',
            unitCostBase: '15000',
            valueBase: '150000',
            type: 'FUEL_CONSUMPTION',
          },
        ],
        totalValueBase: '150000',
      },
    });
  }
});
