import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
} from '@bkdash/contracts';
import { configureMoney } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  PurchaseInvoicesService,
  type ItemsResolver,
  type ResolvedItem,
} from '../src/purchasing/purchase-invoices.service.js';
import { SupplierPaymentsService } from '../src/payments/supplier-payments.service.js';

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const ITEM = '0190f0aa-0000-7000-8000-00000000000a';
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.9 verification (docs/tasks/m2.md, 06-procurement.md, flow 4 of
 * 13-flows.md): the tender/settle model, FIFO and manual allocation, the
 * `PAYMENT` ledger entry, the cached `paidAmount`/`paymentStatus`, voiding and
 * the Idempotency-Key.
 */
describe('supplier payments (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let invoices: PurchaseInvoicesService;
  let payments: SupplierPaymentsService;

  const catalogue = new Map<string, ResolvedItem>([
    [ITEM, { itemId: ITEM, sku: 'SKU-A', name: 'Item A', unitCode: 'KG' }],
  ]);
  const resolver: ItemsResolver = {
    async resolve(itemId: string) {
      return catalogue.get(itemId) ?? null;
    },
  };

  beforeAll(async () => {
    // IQD is BASE (3 decimals), USD the secondary currency (2 decimals): the
    // design's 1 USD = 15,000 IQD example.
    configureMoney({
      base: { code: 'IQD', decimals: 3 },
      secondary: { code: 'USD', decimals: 2 },
    });

    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'procurement'],
      {
        cwd: repoRoot,
        env: { ...process.env, PROCUREMENT_DATABASE_URL: postgres.url },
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
    invoices = new PurchaseInvoicesService({
      prisma,
      outbox,
      items: resolver,
    });
    payments = new SupplierPaymentsService({ prisma, outbox });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  let seq = 0;
  async function newSupplier(): Promise<string> {
    seq += 1;
    const supplier = await prisma.supplier.create({
      data: { code: `SUP-PAY-${seq}`, name: `Payment supplier ${seq}` },
    });
    return supplier.id;
  }

  async function confirmedInvoice(options: {
    supplierId: string;
    amount: string;
    dueDate?: string;
  }) {
    seq += 1;
    const created = await invoices.create({
      actor: ACTOR,
      supplierId: options.supplierId,
      supplierInvoiceNo: `SI-${seq}`,
      invoiceDate: '2026-01-15',
      ...(options.dueDate === undefined ? {} : { dueDate: options.dueDate }),
      currency: 'USD',
      fxRate: '15000',
      lines: [{ itemId: ITEM, quantity: '1', unitPrice: options.amount }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: created.invoice.invoiceId,
    });
    if (!confirmed.ok) {
      throw new Error(`confirm failed: ${confirmed.reason}`);
    }
    return confirmed.invoice;
  }

  function invoiceRow(invoiceId: string) {
    return prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
  }

  it('settles 500 USD of debt with a 7,500,000 IQD tender at the design rate', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '1000' });

    const response = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-01',
      tenderCurrency: 'IQD',
      tenderAmount: '7500000',
      fxRate: '1',
      settleCurrency: 'USD',
      settleAmount: '500',
      method: 'BANK_TRANSFER',
      reference: 'TRF-9',
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;

    const payment = response.payment;
    expect(payment.docNo).toMatch(/^SPY-2026-\d{6}$/);
    expect(payment.tenderCurrency).toBe('IQD');
    expect(payment.tenderAmount).toBe('7500000');
    expect(payment.fxRate).toBe('1');
    expect(payment.baseAmount).toBe('7500000');
    expect(payment.settleCurrency).toBe('USD');
    expect(payment.settleAmount).toBe('500');
    expect(payment.unallocated).toBe('0');
    expect(payment.allocations).toEqual([
      { allocationId: expect.any(String), invoiceId: invoice.invoiceId, amount: '500' },
    ]);

    const row = await invoiceRow(invoice.invoiceId);
    expect(row.paidAmount.toString()).toBe('500');
    expect(row.paymentStatus).toBe('PARTIAL');

    // The supplier ledger carry: negative in the settle currency, negative
    // base, PAYMENT, pointing at the payment.
    const entries = await prisma.supplierLedgerEntry.findMany({
      where: { sourceType: 'SupplierPayment', sourceId: payment.paymentId },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      currency: 'USD',
      entryType: 'PAYMENT',
      reversalOfId: null,
    });
    expect(entries[0].amount.toString()).toBe('-500');
    expect(entries[0].baseAmount.toString()).toBe('-7500000');
    expect(entries[0].fxRate.toString()).toBe('15000');

    const events = await prisma.outboxEvent.findMany({
      where: {
        type: PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
        aggregateId: payment.paymentId,
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      paymentId: payment.paymentId,
      supplierId,
      supplierName: `Payment supplier ${seq - 1}`,
      tenderCurrency: 'IQD',
      tenderAmount: '7500000',
      fxRate: '1',
      baseAmount: '7500000',
      method: 'BANK_TRANSFER',
      accountId: null,
      businessDate: '2026-02-01',
    });
  });

  it('keeps the surplus as a credit with the supplier', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '100' });

    const response = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-02',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '150',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.payment.settleAmount).toBe('150');
    expect(response.payment.unallocated).toBe('50');
    expect(response.payment.allocations).toHaveLength(1);

    const row = await invoiceRow(invoice.invoiceId);
    expect(row.paymentStatus).toBe('PAID');
    expect(row.paidAmount.toString()).toBe('100');

    // The unpaid 50 never became an allocation: the ledger's -150 is the
    // credit, and the supplier's balance in USD is -50.
    const balance = await prisma.supplierLedgerEntry.aggregate({
      where: { supplierId, currency: 'USD' },
      _sum: { amount: true },
    });
    expect(balance._sum.amount?.toString()).toBe('-50');
    expect(
      await prisma.supplierPaymentAllocation.count({
        where: { paymentId: response.payment.paymentId },
      }),
    ).toBe(1);
  });

  it('allocates oldest due first when no allocation is given', async () => {
    const supplierId = await newSupplier();
    const older = await confirmedInvoice({
      supplierId,
      amount: '100',
      dueDate: '2026-01-31',
    });
    const newer = await confirmedInvoice({
      supplierId,
      amount: '200',
      dueDate: '2026-02-28',
    });

    const response = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-03-01',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '250',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(
      response.payment.allocations.map((allocation) => [
        allocation.invoiceId,
        allocation.amount,
      ]),
    ).toEqual([
      [older.invoiceId, '100'],
      [newer.invoiceId, '150'],
    ]);

    const first = await invoiceRow(older.invoiceId);
    const second = await invoiceRow(newer.invoiceId);
    expect(first.paymentStatus).toBe('PAID');
    expect(first.paidAmount.toString()).toBe('100');
    expect(second.paymentStatus).toBe('PARTIAL');
    expect(second.paidAmount.toString()).toBe('150');
  });

  it('refuses an allocation that breaks the settle currency or the bounds', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '100' });

    const wrongCurrency = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-03',
      tenderCurrency: 'IQD',
      tenderAmount: '150000',
      fxRate: '1',
      settleCurrency: 'IQD',
      allocations: [{ invoiceId: invoice.invoiceId, amount: '100' }],
      method: 'CASH',
    });
    expect(wrongCurrency).toEqual({ ok: false, reason: 'invalid_allocation' });

    const tooMuch = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-03',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '200',
      settleCurrency: 'USD',
      allocations: [{ invoiceId: invoice.invoiceId, amount: '120' }],
      method: 'CASH',
    });
    expect(tooMuch).toEqual({
      ok: false,
      reason: 'allocation_exceeds_outstanding',
    });

    const overPayment = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-03',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '50',
      settleCurrency: 'USD',
      allocations: [{ invoiceId: invoice.invoiceId, amount: '80' }],
      method: 'CASH',
    });
    expect(overPayment).toEqual({
      ok: false,
      reason: 'allocation_exceeds_payment',
    });

    // A BASE tender must carry a rate of exactly 1.
    const wrongRate = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-03',
      tenderCurrency: 'IQD',
      tenderAmount: '1000',
      fxRate: '2',
      settleCurrency: 'IQD',
      method: 'CASH',
    });
    expect(wrongRate).toEqual({ ok: false, reason: 'invalid_fx_rate' });

    expect(
      await prisma.supplierPayment.count({ where: { supplierId } }),
    ).toBe(0);
    expect((await invoiceRow(invoice.invoiceId)).paidAmount.toString()).toBe('0');
  });

  // The lost-update class: two concurrent payments read the same outstanding
  // before either commits. The invoice row lock (taken before the
  // outstanding is read) makes the second attempt see the first's
  // allocation, so exactly one of them fits.
  it('lets only one of two concurrent manual allocations fit the outstanding', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '100' });

    const attempt = () =>
      payments.create({
        actor: ACTOR,
        supplierId,
        paymentDate: '2026-02-03',
        tenderCurrency: 'USD',
        fxRate: '15000',
        tenderAmount: '100',
        settleCurrency: 'USD',
        settleAmount: '100',
        allocations: [{ invoiceId: invoice.invoiceId, amount: '100' }],
        method: 'CASH',
      });

    const [a, b] = await Promise.all([attempt(), attempt()]);
    const settled = a.ok ? a : b;
    const refused = a.ok ? b : a;
    expect(settled.ok).toBe(true);
    expect(refused).toEqual({
      ok: false,
      reason: 'allocation_exceeds_outstanding',
    });

    // Exactly one allocation landed and the cached paidAmount never
    // crossed the total.
    const row = await invoiceRow(invoice.invoiceId);
    expect(row.paidAmount.toString()).toBe('100');
    expect(row.paymentStatus).toBe('PAID');
    const allocations = await prisma.supplierPaymentAllocation.findMany({
      where: { invoiceId: invoice.invoiceId, voidedAt: null },
    });
    expect(allocations).toHaveLength(1);
    expect(allocations[0].amount.toString()).toBe('100');
    if (!settled.ok) return;
    expect(settled.payment.allocations).toEqual([
      {
        allocationId: expect.any(String),
        invoiceId: invoice.invoiceId,
        amount: '100',
      },
    ]);
  });

  it('holds two concurrent FIFO payments to one allocation per invoice', async () => {
    const supplierId = await newSupplier();
    const older = await confirmedInvoice({
      supplierId,
      amount: '100',
      dueDate: '2026-03-01',
    });
    const newer = await confirmedInvoice({
      supplierId,
      amount: '100',
      dueDate: '2026-04-01',
    });

    const attempt = () =>
      payments.create({
        actor: ACTOR,
        supplierId,
        paymentDate: '2026-02-03',
        tenderCurrency: 'USD',
        fxRate: '15000',
        tenderAmount: '100',
        settleCurrency: 'USD',
        settleAmount: '100',
        method: 'CASH',
      });

    const [a, b] = await Promise.all([attempt(), attempt()]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);

    // However the two transactions interleave (one may take both invoices
    // if it commits alone, or they may split them), the pair may never
    // allocate an invoice twice: two allocations over two invoices, and
    // each cached paidAmount exactly the total.
    const allocations = await prisma.supplierPaymentAllocation.findMany({
      where: {
        invoiceId: { in: [older.invoiceId, newer.invoiceId] },
        voidedAt: null,
      },
    });
    expect(allocations).toHaveLength(2);
    const rows = await Promise.all([
      invoiceRow(older.invoiceId),
      invoiceRow(newer.invoiceId),
    ]);
    expect(rows.map((row) => row.paidAmount.toString())).toEqual(['100', '100']);
    expect(rows.map((row) => row.paymentStatus)).toEqual(['PAID', 'PAID']);
  });

  it('replays the stored answer for a repeated Idempotency-Key', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '50' });
    const request = {
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-04',
      tenderCurrency: 'USD' as const,
      fxRate: '15000' as const,
      tenderAmount: '20',
      settleCurrency: 'USD' as const,
      method: 'CASH' as const,
      idempotencyKey: 'pay-key-1',
    };

    const first = await payments.create(request);
    const second = await payments.create(request);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    if (!first.ok) return;

    expect(
      await prisma.supplierPayment.count({ where: { supplierId } }),
    ).toBe(1);
    expect(
      await prisma.supplierPaymentAllocation.count({
        where: { invoiceId: invoice.invoiceId },
      }),
    ).toBe(1);
    expect(
      await prisma.outboxEvent.count({
        where: {
          type: PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
          aggregateId: first.payment.paymentId,
        },
      }),
    ).toBe(1);
    expect((await invoiceRow(invoice.invoiceId)).paidAmount.toString()).toBe('20');

    const differentBody = await payments.create({
      ...request,
      tenderAmount: '30',
      settleAmount: '30',
    });
    expect(differentBody).toEqual({ ok: false, reason: 'key_conflict' });
  });

  it('voids with a reversing entry and frees the invoice for cancellation', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '100' });
    const created = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-05',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '100',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    if (!created.ok) throw new Error('payment failed');

    // Rule 2 while the payment is live.
    const blocked = await invoices.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(blocked).toEqual({ ok: false, reason: 'payments_allocated' });

    const voided = await payments.void({
      actor: ACTOR,
      paymentId: created.payment.paymentId,
      reason: 'paid twice',
    });
    expect(voided.ok).toBe(true);
    if (!voided.ok) return;
    expect(voided.payment.status).toBe('VOIDED');
    expect(voided.payment.allocations).toEqual([]);
    // A voided payment owes nothing: no phantom credit from the settle amount.
    expect(voided.payment.unallocated).toBe('0');
    expect(voided.payment.voidReason).toBe('paid twice');

    const row = await invoiceRow(invoice.invoiceId);
    expect(row.paidAmount.toString()).toBe('0');
    expect(row.paymentStatus).toBe('UNPAID');

    const entries = await prisma.supplierLedgerEntry.findMany({
      where: { sourceType: 'SupplierPayment', sourceId: created.payment.paymentId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries[1].entryType).toBe('PAYMENT_VOID');
    expect(entries[1].amount.toString()).toBe('100');
    // 100 USD at 15,000 IQD.
    expect(entries[1].baseAmount.toString()).toBe('1500000');
    expect(entries[1].reversalOfId).toBe(entries[0].id);

    expect(
      await prisma.outboxEvent.count({
        where: {
          type: PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
          aggregateId: created.payment.paymentId,
        },
      }),
    ).toBe(1);

    // The allocation is voided, so the invoice may now be cancelled.
    const cancelled = await invoices.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(cancelled.ok).toBe(true);

    const again = await payments.void({
      actor: ACTOR,
      paymentId: created.payment.paymentId,
    });
    expect(again).toEqual({ ok: false, reason: 'already_voided' });
  });

  it('reads one payment and lists them by supplier', async () => {
    const supplierId = await newSupplier();
    await confirmedInvoice({ supplierId, amount: '10' });
    const created = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-06',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '5',
      settleCurrency: 'USD',
      method: 'OTHER',
    });
    if (!created.ok) throw new Error('payment failed');

    const one = await payments.get({ paymentId: created.payment.paymentId });
    expect(one.ok && one.payment.docNo).toBe(created.payment.docNo);

    const list = await payments.list({ supplierId, limit: 10, offset: 0 });
    expect(list.ok && list.total).toBe(1);
    expect(list.ok && list.payments[0].paymentId).toBe(
      created.payment.paymentId,
    );
  });
});
