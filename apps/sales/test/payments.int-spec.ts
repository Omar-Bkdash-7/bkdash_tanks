import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { claim, requestHash } from '@bkdash/idempotency';
import { configureMoney } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { InvoiceService } from '../src/invoices/invoice.service.js';
import { InvoiceSagaService } from '../src/invoices/invoice-saga.service.js';
import { CustomerPaymentsService } from '../src/payments/customer-payments.service.js';
import { CashSaleService } from '../src/payments/cash-sale.service.js';
import type {
  OrderItemOutcome,
  OrderItemsResolver,
} from '../src/pricing/order-items-resolver.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const TODAY = '2026-03-02';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

/**
 * M4.8 verification of docs/tasks/m4.md: a receipt with a tender and a settle
 * side (`fxRate`, `baseAmount`), automatic oldest-due-first allocation and
 * manual allocation, the cached `paidAmount`/`paymentStatus`, a surplus that
 * stays customer credit, the NEGATIVE `PAYMENT` ledger entry, voiding with a
 * reversing entry, Idempotency-Key replays, the `sales.payment.received` /
 * `voided` events, the cash sale under one key, and a rejected invoice
 * releasing its allocation back to credit.
 */
describe('sales payments (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let payments: CustomerPaymentsService;
  let invoices: InvoiceService;
  let saga: InvoiceSagaService;
  let cashSales: CashSaleService;
  let postgres: StartedPostgres;

  let customerId: string;
  let walkInId: string;
  let itemId: string;

  let sequence = 0;

  const items = new Map<string, OrderItemOutcome>();
  const resolver: OrderItemsResolver = {
    resolve(item: string): Promise<OrderItemOutcome> {
      return Promise.resolve(
        items.get(item) ?? { ok: false, reason: 'not_found' },
      );
    },
  };

  /** An invoice written straight to the state a payment cares about. */
  async function makeInvoice(options: {
    customerId: string;
    total: string;
    currency?: string;
    fxRate?: string;
    invoiceDate?: string;
    dueDate?: string | null;
    status?: 'CONFIRMED' | 'CONFIRMING';
  }): Promise<string> {
    sequence += 1;
    const currency = options.currency ?? 'USD';
    const fxRate = options.fxRate ?? '15000';
    const total = options.total;
    const invoice = await prisma.invoice.create({
      data: {
        // Not INV-…: the InvoiceService under test draws from that sequence.
        invoiceNo: `FIX-2026-${String(sequence).padStart(6, '0')}`,
        customerId: options.customerId,
        customerName: 'Test customer',
        status: options.status ?? 'CONFIRMED',
        currency,
        fxRate,
        invoiceDate: new Date(`${options.invoiceDate ?? TODAY}T00:00:00Z`),
        ...(options.dueDate === undefined || options.dueDate === null
          ? {}
          : { dueDate: new Date(`${options.dueDate}T00:00:00Z`) }),
        deliveryMethod: 'PICKUP',
        subtotal: total,
        total,
        totalBase: (Number(total) * Number(fxRate)).toFixed(2),
      },
      select: { id: true },
    });
    return invoice.id;
  }

  const invoiceState = async (id: string) => {
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id },
      select: { status: true, paidAmount: true, paymentStatus: true },
    });
    return {
      status: invoice.status,
      paidAmount: invoice.paidAmount.toString(),
      paymentStatus: invoice.paymentStatus,
    };
  };

  const ledger = (customer: string) =>
    prisma.customerLedgerEntry.findMany({
      where: { customerId: customer },
      orderBy: { occurredAt: 'asc' },
    });

  const paymentEvents = (paymentId: string) =>
    prisma.outboxEvent.findMany({
      where: { aggregateId: paymentId },
      orderBy: { occurredAt: 'asc' },
    });

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'sales'],
      {
        cwd: repoRoot,
        env: { ...process.env, SALES_DATABASE_URL: postgres.url },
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

    const outbox = new OutboxService();
    payments = new CustomerPaymentsService({
      prisma,
      outbox,
      timeZone: 'Asia/Damascus',
      now: () => new Date('2026-03-05T09:00:00Z'),
    });
    invoices = new InvoiceService({
      prisma,
      outbox,
      items: resolver,
      timeZone: 'Asia/Damascus',
    });
    saga = new InvoiceSagaService({ prisma, outbox });
    cashSales = new CashSaleService({ prisma, invoices, payments });

    itemId = '0190f0aa-0000-7000-8000-0000000a0001';
    items.set(itemId, {
      ok: true,
      item: {
        itemId,
        sku: 'A-100',
        name: 'Water 0.5L',
        unitCode: 'CARTON',
      },
    });

    const retail = await prisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
    });
    await prisma.priceListItem.create({
      data: {
        priceListId: retail.id,
        itemId,
        itemSku: 'A-100',
        itemName: 'Water 0.5L',
        currency: 'SYP',
        minQty: '1',
        unitPrice: '12000',
      },
    });

    const customer = await prisma.customer.create({
      data: {
        code: 'C-0001',
        type: 'WHOLESALE',
        status: 'ACTIVE',
        name: 'Al Noor Trading',
        priceListId: retail.id,
      },
    });
    customerId = customer.id;

    const walkIn = await prisma.customer.create({
      data: {
        code: 'WALKIN',
        type: 'WALK_IN',
        status: 'ACTIVE',
        name: 'Walk-in customer',
        priceListId: retail.id,
        creditLimitBase: '0',
      },
    });
    walkInId = walkIn.id;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('settles an invoice in two currencies and leaves it PARTIAL', async () => {
    const invoiceId = await makeInvoice({ customerId, total: '1000' });

    // 7,500,000 base at 15,000 settles 500 secondary (the design's example).
    const first = await payments.create({
      actor: ACTOR,
      customerId,
      paymentDate: '2026-03-05',
      tenderCurrency: 'SYP',
      tenderAmount: '7500000',
      settleCurrency: 'USD',
      settleAmount: '500',
      method: 'CASH',
      idempotencyKey: 'reference-payment-1',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.payment.receiptNo).toBe('RCT-2026-000001');
    expect(first.payment.fxRate).toBe('1');
    expect(first.payment.baseAmount).toBe('7500000');
    expect(first.payment.settleAmount).toBe('500');
    expect(first.payment.unallocated).toBe('0');
    expect(first.payment.allocations).toHaveLength(1);
    expect(first.payment.allocations[0]?.invoiceId).toBe(invoiceId);
    expect(first.payment.allocations[0]?.amount).toBe('500');

    expect(await invoiceState(invoiceId)).toEqual({
      status: 'CONFIRMED',
      paidAmount: '500',
      paymentStatus: 'PARTIAL',
    });

    const second = await payments.create({
      actor: ACTOR,
      customerId,
      paymentDate: '2026-03-06',
      tenderCurrency: 'USD',
      tenderAmount: '300',
      fxRate: '15000',
      settleCurrency: 'USD',
      settleAmount: '300',
      method: 'BANK_TRANSFER',
      reference: 'TRX-9',
      idempotencyKey: 'reference-payment-2',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.payment.baseAmount).toBe('4500000');
    expect(second.payment.allocations[0]?.amount).toBe('300');

    // 1,000 - 500 - 300 = 200 still owed.
    expect(await invoiceState(invoiceId)).toEqual({
      status: 'CONFIRMED',
      paidAmount: '800',
      paymentStatus: 'PARTIAL',
    });

    const entries = await ledger(customerId);
    expect(entries.map((entry) => entry.entryType)).toEqual([
      'PAYMENT',
      'PAYMENT',
    ]);
    expect(entries.map((entry) => entry.amount.toString())).toEqual([
      '-500',
      '-300',
    ]);
    expect(entries.map((entry) => entry.baseAmount.toString())).toEqual([
      '-7500000',
      '-4500000',
    ]);
    expect(entries.map((entry) => entry.idempotencyKey)).toEqual([
      `PAY:${first.payment.paymentId}`,
      `PAY:${second.payment.paymentId}`,
    ]);

    const events = await paymentEvents(second.payment.paymentId);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('sales.payment.received.v1');
    expect(events[0]?.payload).toMatchObject({
      paymentId: second.payment.paymentId,
      customerId,
      customerName: 'Al Noor Trading',
      tenderCurrency: 'USD',
      tenderAmount: '300',
      fxRate: '15000',
      baseAmount: '4500000',
      method: 'BANK_TRANSFER',
      businessDate: '2026-03-06',
    });
  });

  it('keeps a surplus as customer credit instead of overpaying an invoice', async () => {
    const limited = await prisma.customer.create({
      data: {
        code: 'C-0002',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Homs Market',
      },
    });
    const invoiceId = await makeInvoice({
      customerId: limited.id,
      total: '200',
    });

    const result = await payments.create({
      actor: ACTOR,
      customerId: limited.id,
      paymentDate: '2026-03-05',
      tenderCurrency: 'USD',
      tenderAmount: '300',
      fxRate: '15000',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payment.allocations[0]?.amount).toBe('200');
    expect(result.payment.unallocated).toBe('100');
    expect(await invoiceState(invoiceId)).toEqual({
      status: 'CONFIRMED',
      paidAmount: '200',
      paymentStatus: 'PAID',
    });
    // The whole 300 is money received: the surplus is a ledger credit, not a
    // smaller payment.
    const entries = await ledger(limited.id);
    expect(entries[0]?.amount.toString()).toBe('-300');
  });

  it('allocates oldest due first, undated last', async () => {
    const fifoCustomer = await prisma.customer.create({
      data: {
        code: 'C-0003',
        type: 'WHOLESALE',
        status: 'ACTIVE',
        name: 'Aleppo Supplies',
      },
    });
    const late = await makeInvoice({
      customerId: fifoCustomer.id,
      total: '300',
      invoiceDate: '2026-03-01',
      dueDate: '2026-03-20',
    });
    const earliest = await makeInvoice({
      customerId: fifoCustomer.id,
      total: '400',
      invoiceDate: '2026-02-01',
      dueDate: '2026-03-10',
    });
    const undated = await makeInvoice({
      customerId: fifoCustomer.id,
      total: '100',
      invoiceDate: '2026-01-01',
      dueDate: null,
    });

    const result = await payments.create({
      actor: ACTOR,
      customerId: fifoCustomer.id,
      paymentDate: '2026-03-05',
      tenderCurrency: 'USD',
      tenderAmount: '500',
      fxRate: '15000',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payment.allocations.map((row) => row.invoiceId)).toEqual([
      earliest,
      late,
    ]);
    expect(result.payment.allocations.map((row) => row.amount)).toEqual([
      '400',
      '100',
    ]);

    expect((await invoiceState(earliest)).paymentStatus).toBe('PAID');
    expect(await invoiceState(late)).toMatchObject({
      paidAmount: '100',
      paymentStatus: 'PARTIAL',
    });
    expect((await invoiceState(undated)).paymentStatus).toBe('UNPAID');
  });

  it('refuses a manual allocation that does not fit its invoice or payment', async () => {
    const own = await makeInvoice({ customerId, total: '1000' });
    const foreignCustomer = await prisma.customer.create({
      data: {
        code: 'C-0004',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Latakia Market',
      },
    });
    const foreign = await makeInvoice({
      customerId: foreignCustomer.id,
      total: '1000',
    });

    const message = {
      actor: ACTOR,
      customerId,
      paymentDate: '2026-03-07',
      tenderCurrency: 'USD',
      tenderAmount: '500',
      fxRate: '15000',
      settleCurrency: 'USD',
      method: 'CASH' as const,
    };

    expect(
      await payments.create({
        ...message,
        allocations: [{ invoiceId: foreign, amount: '100' }],
      }),
    ).toEqual({ ok: false, reason: 'invalid_allocation' });

    expect(
      await payments.create({
        ...message,
        allocations: [{ invoiceId: own, amount: '1200' }],
      }),
    ).toEqual({ ok: false, reason: 'allocation_exceeds_outstanding' });

    expect(
      await payments.create({
        ...message,
        tenderAmount: '100',
        allocations: [{ invoiceId: own, amount: '100' }],
      }).then((response) => response.ok),
    ).toBe(true);
  });

  it('replays a receipt under its key and voids it with a reversing entry', async () => {
    const voidCustomer = await prisma.customer.create({
      data: {
        code: 'C-0005',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Tartus Stores',
      },
    });
    const invoiceId = await makeInvoice({
      customerId: voidCustomer.id,
      total: '1000',
    });
    const message = {
      actor: ACTOR,
      customerId: voidCustomer.id,
      paymentDate: '2026-03-08',
      tenderCurrency: 'USD',
      tenderAmount: '300',
      fxRate: '15000',
      settleCurrency: 'USD',
      method: 'CASH' as const,
      idempotencyKey: 'void-scenario-payment',
    };

    const created = await payments.create(message);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const replay = await payments.create(message);
    expect(replay).toEqual(created);
    expect(await prisma.payment.count({ where: { customerId: voidCustomer.id } })).toBe(1);

    const voided = await payments.void({
      actor: ACTOR,
      paymentId: created.payment.paymentId,
      reason: 'wrong receipt',
      idempotencyKey: 'void-scenario-void',
    });
    expect(voided.ok).toBe(true);
    if (!voided.ok) return;
    expect(voided.payment.status).toBe('VOIDED');
    expect(voided.payment.allocations).toEqual([]);
    expect(voided.payment.unallocated).toBe('0');

    expect(await invoiceState(invoiceId)).toMatchObject({
      paidAmount: '0',
      paymentStatus: 'UNPAID',
    });

    const entries = await ledger(voidCustomer.id);
    expect(entries.map((entry) => entry.entryType)).toEqual([
      'PAYMENT',
      'PAYMENT_VOID',
    ]);
    expect(entries[1]?.amount.toString()).toBe('300');
    expect(entries[1]?.reversalOfId).toBe(entries[0]?.id);

    const events = await paymentEvents(created.payment.paymentId);
    expect(events.map((event) => event.type)).toEqual([
      'sales.payment.received.v1',
      'sales.payment.voided.v1',
    ]);

    // A keyed retry replays the void; an unkeyed one is told it is already done.
    await payments.void({
      actor: ACTOR,
      paymentId: created.payment.paymentId,
      reason: 'wrong receipt',
      idempotencyKey: 'void-scenario-void',
    }).then((response) => expect(response.ok).toBe(true));
    expect(
      await payments.void({ actor: ACTOR, paymentId: created.payment.paymentId }),
    ).toEqual({ ok: false, reason: 'already_voided' });

    // The key's states are reported as themselves: another body under the same
    // key is a conflict…
    expect(
      await payments.void({
        actor: ACTOR,
        paymentId: created.payment.paymentId,
        reason: 'a different body',
        idempotencyKey: 'void-scenario-void',
      }),
    ).toEqual({ ok: false, reason: 'key_conflict' });

    // …and a key claimed by a request still in flight is not an answer.
    const inFlight = {
      actor: ACTOR,
      paymentId: created.payment.paymentId,
      reason: 'held in flight',
      idempotencyKey: 'void-in-flight-key',
    };
    await claim(prisma, {
      scope: 'sales.payments.void',
      key: inFlight.idempotencyKey,
      requestHash: requestHash('POST', 'sales.payments.void', {
        ...inFlight,
        idempotencyKey: undefined,
      }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await payments.void(inFlight)).toEqual({
      ok: false,
      reason: 'request_in_progress',
    });
  });

  it('sells at the counter with one key: an invoice and its full payment', async () => {
    const message = {
      actor: ACTOR,
      customerId: walkInId,
      customerName: 'Buyer at the counter',
      customerPhone: '0999999999',
      currency: 'SYP',
      invoiceDate: TODAY,
      lines: [{ itemId, quantity: '2' }],
      tenderCurrency: 'SYP',
      tenderAmount: '24000',
      method: 'CASH' as const,
      idempotencyKey: 'cash-sale-0001',
    };

    const sale = await cashSales.create(message);
    expect(sale.ok).toBe(true);
    if (!sale.ok) return;
    expect(sale.invoice.status).toBe('CONFIRMING');
    expect(sale.invoice.total).toBe('24000');
    expect(sale.invoice.paymentStatus).toBe('PAID');
    expect(sale.payment.settleCurrency).toBe('SYP');
    expect(sale.payment.settleAmount).toBe('24000');
    expect(sale.payment.allocations[0]?.invoiceId).toBe(
      sale.invoice.invoiceId,
    );
    expect(sale.payment.allocations[0]?.amount).toBe('24000');

    const replay = await cashSales.create(message);
    expect(replay).toEqual(sale);
    expect(
      await prisma.invoice.count({ where: { customerId: walkInId } }),
    ).toBe(1);
    expect(
      await prisma.payment.count({ where: { customerId: walkInId } }),
    ).toBe(1);
  });

  it('releases a counter sale allocation when inventory rejects the invoice', async () => {
    const invoice = await prisma.invoice.findFirstOrThrow({
      where: { customerId: walkInId },
      orderBy: { createdAt: 'desc' },
    });

    await prisma.$transaction((tx) =>
      saga.applyRejected(tx, {
        sourceType: 'SALES_INVOICE',
        sourceId: invoice.id,
        reasons: [{ itemId, requested: '2', available: '0' }],
      }),
    );

    expect(await invoiceState(invoice.id)).toMatchObject({
      status: 'REJECTED',
      paidAmount: '0',
      paymentStatus: 'UNPAID',
    });
    const allocations = await prisma.paymentAllocation.findMany({
      where: { invoiceId: invoice.id },
    });
    expect(allocations).toHaveLength(1);
    expect(allocations[0]?.voidedAt).not.toBeNull();

    // The money was received: the receipt stands, unallocated, as a credit.
    const payment = await prisma.payment.findFirstOrThrow({
      where: { customerId: walkInId },
    });
    const snapshot = await payments.get({ paymentId: payment.id });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;
    expect(snapshot.payment.unallocated).toBe('24000');
  });
});
