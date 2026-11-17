import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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
import { SupplierReportsService } from '../src/reports/supplier-reports.service.js';
import { OpeningBalanceService } from '../src/reports/opening-balance.service.js';
import { ReconciliationService } from '../src/reports/reconciliation.service.js';

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const ITEM = '0190f0aa-0000-7000-8000-00000000000a';
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.10 verification (docs/tasks/m2.md, 06-procurement.md, flow 5 of
 * 13-flows.md): the per-currency statement, the opening balance, the aging
 * report and the reconciliation job.
 */
describe('supplier statements (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let invoices: PurchaseInvoicesService;
  let payments: SupplierPaymentsService;
  let reports: SupplierReportsService;
  let openings: OpeningBalanceService;
  let reconciliation: ReconciliationService;

  const catalogue = new Map<string, ResolvedItem>([
    [ITEM, { itemId: ITEM, sku: 'SKU-A', name: 'Item A', unitCode: 'KG' }],
  ]);
  const resolver: ItemsResolver = {
    async resolve(itemId: string) {
      return catalogue.get(itemId) ?? null;
    },
  };

  beforeAll(async () => {
    // IQD is BASE (3 decimals), USD the secondary currency (2 decimals).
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
    invoices = new PurchaseInvoicesService({ prisma, outbox, items: resolver });
    payments = new SupplierPaymentsService({ prisma, outbox });
    reports = new SupplierReportsService(prisma);
    openings = new OpeningBalanceService(prisma);
    reconciliation = new ReconciliationService(prisma);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  let seq = 0;
  async function newSupplier(): Promise<string> {
    seq += 1;
    const supplier = await prisma.supplier.create({
      data: { code: `SUP-ST-${seq}`, name: `Statement supplier ${seq}` },
    });
    return supplier.id;
  }

  async function confirmedInvoice(options: {
    supplierId: string;
    amount: string;
    currency?: 'USD' | 'IQD';
    dueDate?: string;
    invoiceDate?: string;
  }) {
    seq += 1;
    const currency = options.currency ?? 'USD';
    const created = await invoices.create({
      actor: ACTOR,
      supplierId: options.supplierId,
      supplierInvoiceNo: `ST-${seq}`,
      invoiceDate: options.invoiceDate ?? '2026-01-15',
      ...(options.dueDate === undefined ? {} : { dueDate: options.dueDate }),
      currency,
      fxRate: currency === 'IQD' ? '1' : '15000',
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

  it('reports a two-currency statement whose closing balance is the ledger sum', async () => {
    const supplierId = await newSupplier();
    await confirmedInvoice({ supplierId, amount: '1000' });
    const opening = await openings.open({
      actor: ACTOR,
      supplierId,
      currency: 'IQD',
      amount: '500000',
      businessDate: '2025-12-31',
    });
    expect(opening.ok).toBe(true);

    const inUsd = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-01',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '400',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(inUsd.ok).toBe(true);

    const inIqd = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-01',
      tenderCurrency: 'IQD',
      tenderAmount: '200000',
      settleCurrency: 'IQD',
      method: 'CASH',
    });
    expect(inIqd.ok).toBe(true);

    // USD: an INVOICE of 1,000 and a PAYMENT of 400 -> 600.
    const usd = await reports.statement({
      supplierId,
      currency: 'USD',
    });
    expect(usd.ok).toBe(true);
    if (!usd.ok) return;
    expect(usd.entries.map((entry) => [entry.entryType, entry.amount])).toEqual([
      ['INVOICE', '1000'],
      ['PAYMENT', '-400'],
    ]);
    expect(usd.openingBalance).toBe('0');
    expect(usd.closingBalance).toBe('600');

    // IQD: an OPENING_BALANCE of 500,000 and a PAYMENT of 200,000 -> 300,000.
    const iqd = await reports.statement({ supplierId, currency: 'IQD' });
    expect(iqd.ok).toBe(true);
    if (!iqd.ok) return;
    expect(iqd.entries.map((entry) => [entry.entryType, entry.amount])).toEqual([
      ['OPENING_BALANCE', '500000'],
      ['PAYMENT', '-200000'],
    ]);
    expect(iqd.closingBalance).toBe('300000');

    // The manual calculation: the sum of `amount` per currency.
    for (const [currency, closing] of [
      ['USD', usd.closingBalance],
      ['IQD', iqd.closingBalance],
    ] as const) {
      const sum = await prisma.supplierLedgerEntry.aggregate({
        where: { supplierId, currency },
        _sum: { amount: true },
      });
      expect(sum._sum.amount?.toString()).toBe(closing);
    }

    // A window: from 2026-02-01 the opening is the invoice, the entry the
    // payment, and the closing is unchanged.
    const windowed = await reports.statement({
      supplierId,
      currency: 'USD',
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(windowed.ok).toBe(true);
    if (!windowed.ok) return;
    expect(windowed.openingBalance).toBe('1000');
    expect(windowed.entries).toHaveLength(1);
    expect(windowed.entries[0].entryType).toBe('PAYMENT');
    expect(windowed.closingBalance).toBe('600');
  });

  it('refuses a late opening balance unless the caller permits it', async () => {
    const supplierId = await newSupplier();
    await confirmedInvoice({ supplierId, amount: '100' });

    const refused = await openings.open({
      actor: ACTOR,
      supplierId,
      currency: 'USD',
      amount: '50',
      fxRate: '15000',
      businessDate: '2025-12-31',
    });
    expect(refused).toEqual({ ok: false, reason: 'entries_exist' });

    // Permitted: the go-live number is entered after the ledger moved.
    const permitted = await openings.open({
      actor: ACTOR,
      supplierId,
      currency: 'USD',
      amount: '-50',
      fxRate: '15000',
      businessDate: '2025-12-31',
      allowNonEmpty: true,
      note: 'go-live credit',
    });
    expect(permitted.ok).toBe(true);
    if (!permitted.ok) return;
    expect(permitted.entry.entryType).toBe('OPENING_BALANCE');
    expect(permitted.entry.amount).toBe('-50');
    expect(permitted.entry.baseAmount).toBe('-750000');

    const again = await openings.open({
      actor: ACTOR,
      supplierId,
      currency: 'USD',
      amount: '10',
      fxRate: '15000',
      businessDate: '2025-12-31',
      allowNonEmpty: true,
    });
    expect(again).toEqual({ ok: false, reason: 'already_opened' });

    const wrongRate = await openings.open({
      actor: ACTOR,
      supplierId,
      currency: 'IQD',
      amount: '10',
      fxRate: '2',
      businessDate: '2025-12-31',
    });
    expect(wrongRate).toEqual({ ok: false, reason: 'invalid_fx_rate' });

    const statement = await reports.statement({ supplierId, currency: 'USD' });
    expect(statement.ok && statement.closingBalance).toBe('50');
    expect(
      statement.ok && statement.entries.map((entry) => entry.entryType),
    ).toEqual(['OPENING_BALANCE', 'INVOICE']);
  });

  it('reports open invoices with aging buckets and per-currency totals', async () => {
    const supplierId = await newSupplier();
    const veryLate = await confirmedInvoice({
      supplierId,
      amount: '300',
      dueDate: '2025-11-20',
    });
    const late = await confirmedInvoice({
      supplierId,
      amount: '200',
      dueDate: '2026-02-15',
    });
    await confirmedInvoice({
      supplierId,
      amount: '100',
      invoiceDate: '2026-03-05',
    });
    // Half of the 200 invoice is paid: the report shows what is still open.
    const partial = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-20',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '100',
      settleCurrency: 'USD',
      method: 'CASH',
      allocations: [{ invoiceId: late.invoiceId, amount: '100' }],
    });
    expect(partial.ok).toBe(true);

    const report = await reports.openInvoices({
      supplierId,
      asOf: '2026-03-01',
    });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.asOf).toBe('2026-03-01');
    expect(
      report.rows.map((row) => [row.invoiceId, row.outstanding, row.bucket]),
    ).toEqual([
      [veryLate.invoiceId, '300', 'DUE_90_PLUS'],
      [late.invoiceId, '100', 'DUE_1_30'],
      [expect.any(String), '100', 'NOT_DUE'],
    ]);
    expect(report.rows[0].daysOverdue).toBe(101);
    expect(report.rows[1].daysOverdue).toBe(14);
    expect(report.totals).toEqual([{ currency: 'USD', outstanding: '500' }]);
    expect(
      report.buckets.map((bucket) => [bucket.bucket, bucket.outstanding]),
    ).toEqual([
      ['DUE_90_PLUS', '300'],
      ['DUE_1_30', '100'],
      ['NOT_DUE', '100'],
    ]);
  });

  it('repairs a deliberately changed paidAmount and reports nothing on a clean run', async () => {
    const supplierId = await newSupplier();
    const invoice = await confirmedInvoice({ supplierId, amount: '1000' });
    const payment = await payments.create({
      actor: ACTOR,
      supplierId,
      paymentDate: '2026-02-01',
      tenderCurrency: 'USD',
      fxRate: '15000',
      tenderAmount: '400',
      settleCurrency: 'USD',
      method: 'CASH',
    });
    expect(payment.ok).toBe(true);

    await prisma.purchaseInvoice.update({
      where: { id: invoice.invoiceId },
      data: { paidAmount: '0', paymentStatus: 'UNPAID' },
    });

    const repaired = await reconciliation.reconcile({ supplierId });
    expect(repaired.checked).toBe(1);
    expect(repaired.repairs).toEqual([
      {
        invoiceId: invoice.invoiceId,
        docNo: invoice.docNo,
        storedPaidAmount: '0',
        actualPaidAmount: '400',
        storedPaymentStatus: 'UNPAID',
        actualPaymentStatus: 'PARTIAL',
      },
    ]);
    const row = await prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoice.invoiceId },
    });
    expect(row.paidAmount.toString()).toBe('400');
    expect(row.paymentStatus).toBe('PARTIAL');

    const clean = await reconciliation.reconcile({ supplierId });
    expect(clean).toEqual({ ok: true, checked: 1, repairs: [] });
  });
});
