import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  HR_WAGE_PAID_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AccountsService } from '../src/accounts/accounts.service.js';
import { CategoriesService } from '../src/categories/categories.service.js';
import { FinanceEventsConsumer } from '../src/events/finance-events.consumer.js';
import { ExpensesService } from '../src/expenses/expenses.service.js';
import { METRIC_KEYS, MetricsService } from '../src/metrics/metrics.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

class TestConsumer extends FinanceEventsConsumer {
  applyEnvelope(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

/**
 * M5.8 verification of docs/tasks/m5.md: the projections match the documents,
 * a double delivery changes nothing, a cancellation reverses its document's
 * facts, and a rebuild from the journal reproduces the same numbers.
 */
describe('finance daily metrics (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let consumer: TestConsumer;
  let metrics: MetricsService;
  let expenses: ExpensesService;
  let postgres: StartedPostgres;
  const actor = { userId: randomUUID() };
  const state: { accountId: string; categoryId: string } = {
    accountId: '',
    categoryId: '',
  };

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
    metrics = new MetricsService(prisma);
    expenses = new ExpensesService(prisma);
    consumer = new TestConsumer({} as never, {
      client: prisma,
      queue: 'finance.sales',
      dlq: 'finance.sales.dlq',
      baseCurrency: 'SYP',
    });

    const created = await new AccountsService(prisma).create({
      code: 'CASH-SYP',
      name: 'Cash SYP',
      type: 'CASH',
      currency: 'SYP',
      openingBalance: '0',
      openingDate: '2026-11-01',
      isDefault: true,
      actor,
    });
    if (!created.ok) throw new Error('account refused');
    state.accountId = created.account.accountId;

    const category = await new CategoriesService(prisma).create({
      code: 'FUEL',
      name: 'وقود',
      sortOrder: 10,
      actor,
    });
    if (!category.ok) throw new Error('category refused');
    state.categoryId = category.category.categoryId;
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  function daysAgo(days: number): string {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - days);
    return date.toISOString().slice(0, 10);
  }

  function invoiceConfirmed(invoiceId: string, date: string): EventEnvelope {
    return makeEventEnvelope({
      type: SALES_INVOICE_CONFIRMED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: randomUUID(),
      actor,
      data: {
        invoiceId,
        invoiceNo: 'INV-2026-000001',
        orderId: null,
        customerId: randomUUID(),
        currency: 'USD',
        fxRate: '15000',
        businessDate: date,
        total: '100',
        totalBase: '1500000',
        cogsBase: '900000',
      },
    });
  }

  async function metric(
    key: string,
    date: string,
    dimension = '',
    currency = 'SYP',
  ) {
    return prisma.dailyMetric.findUnique({
      where: {
        date_metricKey_dimension_currency: {
          date: new Date(`${date}T00:00:00.000Z`),
          metricKey: key,
          dimension,
          currency,
        },
      },
    });
  }

  it('projects an invoice into sales.invoiced and sales.cogs', async () => {
    const date = daysAgo(30);
    await consumer.applyEnvelope(invoiceConfirmed(randomUUID(), date));

    const invoiced = await metric(METRIC_KEYS.salesInvoiced, date, '', 'USD');
    expect(invoiced?.amount.toString()).toBe('100');
    expect(invoiced?.amountBase.toString()).toBe('1500000');
    expect(invoiced?.count).toBe(1);

    const cogs = await metric(METRIC_KEYS.salesCogs, date);
    expect(cogs?.amountBase.toString()).toBe('900000');
  });

  it('adds nothing when the same event is delivered twice', async () => {
    const date = daysAgo(29);
    const envelope = invoiceConfirmed(randomUUID(), date);
    await consumer.applyEnvelope(envelope);
    await consumer.applyEnvelope(envelope);

    const invoiced = await metric(METRIC_KEYS.salesInvoiced, date, '', 'USD');
    expect(invoiced?.count).toBe(1);
    expect(invoiced?.amountBase.toString()).toBe('1500000');
    expect(await prisma.dailyMetricFact.count({ where: { businessDate: new Date(`${date}T00:00:00.000Z`) } })).toBe(2);
  });

  it('reverses an invoice cancellation back to zero', async () => {
    const date = daysAgo(28);
    const invoiceId = randomUUID();
    await consumer.applyEnvelope(invoiceConfirmed(invoiceId, date));

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: SALES_INVOICE_CANCELLED_EVENT,
        version: 1,
        producer: 'sales',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data: {
          invoiceId,
          invoiceNo: 'INV-2026-000001',
          reason: 'wrong customer',
          businessDate: date,
          lines: [
            {
              lineId: randomUUID(),
              itemId: randomUUID(),
              quantity: '1',
              unitCostBase: '900000',
            },
          ],
        },
      }),
    );

    const invoiced = await metric(METRIC_KEYS.salesInvoiced, date, '', 'USD');
    const cogs = await metric(METRIC_KEYS.salesCogs, date);
    expect(invoiced?.amountBase.toString()).toBe('0');
    expect(invoiced?.count).toBe(0);
    expect(cogs?.amountBase.toString()).toBe('0');
  });

  it('projects purchase invoices and reverses their cancellation', async () => {
    const date = daysAgo(27);
    const invoiceId = randomUUID();
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
        version: 1,
        producer: 'procurement',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data: {
          invoiceId,
          supplierId: randomUUID(),
          currency: 'SYP',
          fxRate: '1',
          total: '5000',
          totalBase: '5000',
          businessDate: date,
          lines: [
            {
              lineId: randomUUID(),
              itemId: randomUUID(),
              quantity: '2',
              unitCostBase: '2500',
            },
          ],
        },
      }),
    );
    const invoiced = await metric(METRIC_KEYS.purchasesInvoiced, date);
    expect(invoiced?.amountBase.toString()).toBe('5000');

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
        version: 1,
        producer: 'procurement',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data: { invoiceId, reason: null },
      }),
    );
    const after = await metric(METRIC_KEYS.purchasesInvoiced, date);
    expect(after?.amountBase.toString()).toBe('0');
  });

  it('projects production good and reject units per item, then reverses the run', async () => {
    const date = daysAgo(26);
    const runId = randomUUID();
    const itemId = randomUUID();
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PRODUCTION_RUN_COMPLETED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data: {
          runId,
          businessDate: date,
          materials: [{ materialItemId: randomUUID(), actualQty: '10' }],
          outputs: [
            {
              itemId,
              goodQty: '9',
              rejectQty: '1',
              allocationWeight: '1',
            },
          ],
          extraCostBase: '0',
        },
      }),
    );

    const good = await metric(METRIC_KEYS.productionGoodUnits, date, itemId);
    const reject = await metric(
      METRIC_KEYS.productionRejectUnits,
      date,
      itemId,
    );
    expect(good?.amount.toString()).toBe('9');
    expect(reject?.amount.toString()).toBe('1');

    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PRODUCTION_RUN_REVERSED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data: { runId },
      }),
    );
    const after = await metric(METRIC_KEYS.productionGoodUnits, date, itemId);
    expect(after?.amount.toString()).toBe('0');
  });

  it('projects an expense by category and reverses its void', async () => {
    const date = daysAgo(25);
    const created = await expenses.create({
      categoryId: state.categoryId,
      accountId: state.accountId,
      description: 'Diesel',
      amount: '200',
      currency: 'SYP',
      fxRate: '1',
      expenseDate: date,
      actor,
    });
    if (!created.ok) throw new Error('expense refused');

    const before = await metric(METRIC_KEYS.expensesTotal, date, 'FUEL');
    expect(before?.amountBase.toString()).toBe('200');
    expect(before?.count).toBe(1);

    await expenses.void({
      expenseId: created.expense.expenseId,
      reason: 'entered twice',
      actor,
    });
    const after = await metric(METRIC_KEYS.expensesTotal, date, 'FUEL');
    expect(after?.amountBase.toString()).toBe('0');
  });

  it('projects collected, purchases paid, wages and returns', async () => {
    const date = daysAgo(24);
    const envelope = (type: string, producer: string, data: object) =>
      makeEventEnvelope({
        type,
        version: 1,
        producer,
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor,
        data,
      } as never);

    await consumer.applyEnvelope(
      envelope(SALES_PAYMENT_RECEIVED_EVENT, 'sales', {
        paymentId: randomUUID(),
        customerId: randomUUID(),
        customerName: 'Customer',
        tenderCurrency: 'SYP',
        tenderAmount: '300',
        fxRate: '1',
        baseAmount: '300',
        method: 'CASH',
        accountId: null,
        businessDate: date,
      }),
    );
    const collected = await metric(METRIC_KEYS.salesCollected, date);
    expect(collected?.amountBase.toString()).toBe('300');

    await consumer.applyEnvelope(
      envelope(PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT, 'procurement', {
        paymentId: randomUUID(),
        supplierId: randomUUID(),
        supplierName: 'Supplier',
        tenderCurrency: 'SYP',
        tenderAmount: '700',
        fxRate: '1',
        baseAmount: '700',
        method: 'CASH',
        accountId: null,
        businessDate: date,
      }),
    );
    const paid = await metric(METRIC_KEYS.purchasesPaid, date);
    expect(paid?.amountBase.toString()).toBe('-700');

    await consumer.applyEnvelope(
      envelope(HR_WAGE_PAID_EVENT, 'hr', {
        payrollItemId: randomUUID(),
        workerId: randomUUID(),
        workerName: 'Worker',
        netAmount: '90',
        currency: 'SYP',
        fxRate: '1',
        accountId: null,
        periodName: '2026-11',
        businessDate: date,
      }),
    );
    const wages = await metric(METRIC_KEYS.wagesPaid, date);
    expect(wages?.amountBase.toString()).toBe('-90');

    await consumer.applyEnvelope(
      envelope(SALES_RETURN_CONFIRMED_EVENT, 'sales', {
        returnId: randomUUID(),
        returnNo: 'RET-2026-000001',
        invoiceId: randomUUID(),
        customerId: randomUUID(),
        currency: 'SYP',
        businessDate: date,
        totalBase: '120',
        lines: [
          {
            lineId: randomUUID(),
            invoiceLineId: randomUUID(),
            itemId: randomUUID(),
            quantity: '1',
            condition: 'RESTOCK',
            unitCostBase: '100',
          },
        ],
      }),
    );
    const returned = await metric(METRIC_KEYS.salesReturned, date);
    expect(returned?.amountBase.toString()).toBe('120');
  });

  it('rebuilds the projection from its journal', async () => {
    const before = await prisma.dailyMetric.findMany({
      orderBy: [{ date: 'asc' }, { metricKey: 'asc' }],
    });
    // Wipe the projection as an operator's mistake would.
    await prisma.dailyMetric.deleteMany({});

    const result = await metrics.rebuild();
    expect(result.rows).toBe(before.length);
    expect(result.facts).toBe(await prisma.dailyMetricFact.count());

    const after = await prisma.dailyMetric.findMany({
      orderBy: [{ date: 'asc' }, { metricKey: 'asc' }],
    });
    expect(
      after.map((row) => [
        row.date.toISOString(),
        row.metricKey,
        row.dimension,
        row.currency,
        row.amount.toString(),
        row.amountBase.toString(),
        row.count,
      ]),
    ).toEqual(
      before.map((row) => [
        row.date.toISOString(),
        row.metricKey,
        row.dimension,
        row.currency,
        row.amount.toString(),
        row.amountBase.toString(),
        row.count,
      ]),
    );
  });
});
