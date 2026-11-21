import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
  HR_WAGE_PAID_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_PAYMENT_VOIDED_EVENT,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AccountsService } from '../src/accounts/accounts.service.js';
import {
  FINANCE_SALES_DLQ,
  FINANCE_SALES_QUEUE,
  FinanceEventsConsumer,
} from '../src/events/finance-events.consumer.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/** Exposes the protected pipeline (the base class owns the amqp plumbing). */
class TestLedgerConsumer extends FinanceEventsConsumer {
  applyEnvelope(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

/**
 * M5.7 verification of docs/tasks/m5.md (10-finance.md `ledger_entries`, rule
 * 4): a customer payment in two currencies lands in the two cashboxes in the
 * right currencies, a duplicate event adds no entry, and a payment in a
 * currency without a default account is refused as a poison message — the
 * shape that goes straight to the DLQ with an alert.
 */
describe('finance ledger consumers (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accounts: AccountsService;
  let consumer: TestLedgerConsumer;
  let postgres: StartedPostgres;
  const actor = { userId: randomUUID() };
  const state: { sypAccountId: string; usdAccountId: string } = {
    sypAccountId: '',
    usdAccountId: '',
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
    accounts = new AccountsService(prisma);
    consumer = new TestLedgerConsumer({} as never, {
      client: prisma,
      queue: FINANCE_SALES_QUEUE,
      dlq: FINANCE_SALES_DLQ,
      baseCurrency: 'SYP',
      logger: {
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      } as never,
    });

    for (const [code, currency] of [
      ['CASH-SYP', 'SYP'],
      ['CASH-USD', 'USD'],
    ] as const) {
      const created = await accounts.create({
        code,
        name: `Cash ${currency}`,
        type: 'CASH',
        currency,
        openingBalance: '0',
        openingDate: '2026-11-01',
        isDefault: true,
        actor,
      });
      if (!created.ok) {
        throw new Error(`account ${code} refused: ${created.reason}`);
      }
      if (currency === 'SYP') state.sypAccountId = created.account.accountId;
      else state.usdAccountId = created.account.accountId;
    }
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  function salesPayment(
    paymentId: string,
    tenderCurrency: string,
    tenderAmount: string,
    baseAmount: string,
    fxRate: string,
  ): EventEnvelope {
    return makeEventEnvelope({
      type: SALES_PAYMENT_RECEIVED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: newEventId(),
      actor: { userId: randomUUID() },
      data: {
        paymentId,
        customerId: randomUUID(),
        customerName: 'Customer',
        tenderCurrency,
        tenderAmount,
        fxRate,
        baseAmount,
        method: 'CASH',
        accountId: null,
        businessDate: '2026-11-20',
      },
    });
  }

  it('books a customer payment into the cashbox of its currency', async () => {
    const paymentId = randomUUID();
    await consumer.applyEnvelope(
      salesPayment(paymentId, 'USD', '100', '1500000', '15000'),
    );

    const entry = await prisma.ledgerEntry.findFirstOrThrow({
      where: { sourceType: 'SalesPayment', sourceId: paymentId },
    });
    expect(entry).toMatchObject({
      accountId: state.usdAccountId,
      currency: 'USD',
      entryType: 'CUSTOMER_PAYMENT',
      counterpartyType: 'CUSTOMER',
      sourceService: 'sales',
    });
    expect(entry.amount.toString()).toBe('100');
    expect(entry.amountBase.toString()).toBe('1500000');

    // The same payment in the base currency lands in the other cashbox.
    const liraPayment = randomUUID();
    await consumer.applyEnvelope(
      salesPayment(liraPayment, 'SYP', '50000', '50000', '1'),
    );
    const liraEntry = await prisma.ledgerEntry.findFirstOrThrow({
      where: { sourceType: 'SalesPayment', sourceId: liraPayment },
    });
    expect(liraEntry.accountId).toBe(state.sypAccountId);
    expect(liraEntry.currency).toBe('SYP');
    expect(liraEntry.amount.toString()).toBe('50000');
  });

  it('adds no entry when the same event is delivered twice', async () => {
    const paymentId = randomUUID();
    const envelope = salesPayment(paymentId, 'USD', '25', '375000', '15000');

    await consumer.applyEnvelope(envelope);
    await consumer.applyEnvelope(envelope);

    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'SalesPayment', sourceId: paymentId },
      }),
    ).toBe(1);
    expect(
      await prisma.processedMessage.count({
        where: { consumer: 'finance-events', messageId: envelope.id },
      }),
    ).toBe(1);
  });

  it('adds no entry when a new event id repeats an already-booked payment', async () => {
    const paymentId = randomUUID();
    await consumer.applyEnvelope(
      salesPayment(paymentId, 'USD', '10', '150000', '15000'),
    );
    // A redelivery that was re-published with a fresh envelope id: the entry's
    // own idempotency key is what makes it a no-op.
    await consumer.applyEnvelope(
      salesPayment(paymentId, 'USD', '10', '150000', '15000'),
    );

    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'SalesPayment', sourceId: paymentId },
      }),
    ).toBe(1);
  });

  it('reverses a voided payment and stays idempotent', async () => {
    const paymentId = randomUUID();
    await consumer.applyEnvelope(
      salesPayment(paymentId, 'USD', '40', '600000', '15000'),
    );

    const voided = makeEventEnvelope({
      type: SALES_PAYMENT_VOIDED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: newEventId(),
      actor: { userId: randomUUID() },
      data: { paymentId },
    });
    await consumer.applyEnvelope(voided);
    await consumer.applyEnvelope(voided);

    const entries = await prisma.ledgerEntry.findMany({
      where: { sourceType: 'SalesPayment', sourceId: paymentId },
    });
    expect(entries).toHaveLength(2);
    const original = entries.find((entry) => entry.reversalOfId === null);
    const mirror = entries.find((entry) => entry.reversalOfId !== null);
    expect(mirror?.amount.toString()).toBe('-40');
    expect(mirror?.amountBase.toString()).toBe('-600000');
    expect(mirror?.reversalOfId).toBe(original?.id);
  });

  it('books supplier payments as money out and wages and advances likewise', async () => {
    const supplierPaymentId = randomUUID();
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
        version: 1,
        producer: 'procurement',
        occurredAt: new Date().toISOString(),
        correlationId: newEventId(),
        actor: { userId: randomUUID() },
        data: {
          paymentId: supplierPaymentId,
          supplierId: randomUUID(),
          supplierName: 'Supplier',
          tenderCurrency: 'SYP',
          tenderAmount: '7000',
          fxRate: '1',
          baseAmount: '7000',
          method: 'CASH',
          accountId: null,
          businessDate: '2026-11-20',
        },
      }),
    );
    const supplierEntry = await prisma.ledgerEntry.findFirstOrThrow({
      where: { sourceType: 'SupplierPayment', sourceId: supplierPaymentId },
    });
    expect(supplierEntry.entryType).toBe('SUPPLIER_PAYMENT');
    expect(supplierEntry.amount.toString()).toBe('-7000');

    // Then its void writes the mirror.
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
        version: 1,
        producer: 'procurement',
        occurredAt: new Date().toISOString(),
        correlationId: newEventId(),
        actor: { userId: randomUUID() },
        data: { paymentId: supplierPaymentId },
      }),
    );
    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'SupplierPayment', sourceId: supplierPaymentId },
      }),
    ).toBe(2);

    const wageItemId = randomUUID();
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: HR_WAGE_PAID_EVENT,
        version: 1,
        producer: 'hr',
        occurredAt: new Date().toISOString(),
        correlationId: newEventId(),
        actor: { userId: randomUUID() },
        data: {
          payrollItemId: wageItemId,
          workerId: randomUUID(),
          workerName: 'Worker',
          netAmount: '130',
          currency: 'SYP',
          fxRate: '1',
          accountId: null,
          periodName: '2026-11',
          businessDate: '2026-11-30',
        },
      }),
    );
    const wage = await prisma.ledgerEntry.findFirstOrThrow({
      where: { sourceType: 'PayrollItem', sourceId: wageItemId },
    });
    expect(wage.entryType).toBe('WAGE_PAYMENT');
    expect(wage.amount.toString()).toBe('-130');

    const advanceId = randomUUID();
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: HR_ADVANCE_PAID_EVENT,
        version: 1,
        producer: 'hr',
        occurredAt: new Date().toISOString(),
        correlationId: newEventId(),
        actor: { userId: randomUUID() },
        data: {
          adjustmentId: advanceId,
          workerId: randomUUID(),
          workerName: 'Worker',
          amount: '20',
          currency: 'USD',
          fxRate: '15000',
          accountId: null,
          businessDate: '2026-11-20',
        },
      }),
    );
    const advance = await prisma.ledgerEntry.findFirstOrThrow({
      where: { sourceType: 'WageAdjustment', sourceId: advanceId },
    });
    expect(advance).toMatchObject({ entryType: 'ADVANCE_PAYMENT', currency: 'USD' });
    expect(advance.amount.toString()).toBe('-20');
    // hr's events carry no base amount: it is amount × fxRate.
    expect(advance.amountBase.toString()).toBe('-300000');

    // The advance's void mirrors it.
    await consumer.applyEnvelope(
      makeEventEnvelope({
        type: HR_ADVANCE_VOIDED_EVENT,
        version: 1,
        producer: 'hr',
        occurredAt: new Date().toISOString(),
        correlationId: newEventId(),
        actor: { userId: randomUUID() },
        data: { adjustmentId: advanceId },
      }),
    );
    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'WageAdjustment', sourceId: advanceId },
      }),
    ).toBe(2);
  });

  it('refuses a currency without a default account as a poison message', async () => {
    const paymentId = randomUUID();
    const envelope = makeEventEnvelope({
      type: SALES_PAYMENT_RECEIVED_EVENT,
      version: 1,
      producer: 'sales',
      occurredAt: new Date().toISOString(),
      correlationId: newEventId(),
      actor: { userId: randomUUID() },
      data: {
        paymentId,
        customerId: randomUUID(),
        customerName: 'Customer',
        tenderCurrency: 'EUR',
        tenderAmount: '10',
        fxRate: '12000',
        baseAmount: '120000',
        method: 'CASH',
        accountId: null,
        businessDate: '2026-11-20',
      },
    });

    const failure = await consumer.applyEnvelope(envelope).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain('no default account for EUR');
    // The marker the base class routes straight to the DLQ (no retries).
    expect((failure as { poison?: boolean }).poison).toBe(true);

    // Nothing was booked and the event was not marked as processed.
    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'SalesPayment', sourceId: paymentId },
      }),
    ).toBe(0);
    expect(
      await prisma.processedMessage.count({
        where: { consumer: 'finance-events', messageId: envelope.id },
      }),
    ).toBe(0);
  });

  it('refuses an explicit account in another currency', async () => {
    const envelope = salesPayment(randomUUID(), 'SYP', '10', '10', '1');
    const failure = await consumer
      .applyEnvelope({
        ...envelope,
        data: { ...envelope.data, accountId: state.usdAccountId },
      })
      .catch((error) => error);

    expect(failure.message).toContain('the event is SYP');
    expect((failure as { poison?: boolean }).poison).toBe(true);
  });
});

/** A fresh uuid v4 for envelope ids (the contract validates the shape). */
function newEventId(): string {
  return randomUUID();
}
