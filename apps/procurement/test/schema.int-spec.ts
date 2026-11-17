import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.6 verification of docs/tasks/m2.md: the procurement migration applies to
 * an empty database, and the two invariants the design hands to SQL hold —
 * `purchase_invoices.doc_no` is unique and a line quantity is greater than
 * zero (02-conventions.md: CHECK constraints live in the migration).
 */
describe('procurement schema (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

  beforeAll(async () => {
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
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates the domain and the shared structural tables', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tables = rows.map((row) => row.table_name);
    for (const table of [
      'suppliers',
      'purchase_invoices',
      'purchase_invoice_lines',
      'supplier_payments',
      'supplier_payment_allocations',
      'supplier_ledger_entries',
      'outbox_events',
      'processed_messages',
      'document_sequences',
      'status_history',
      'audit_trail',
      'idempotency_keys',
    ]) {
      expect(tables).toContain(table);
    }
  });

  let supplierId: string;
  beforeAll(async () => {
    const supplier = await prisma.supplier.create({
      data: {
        code: 'SUP-SCHEMA',
        name: 'Schema supplier',
        defaultCurrency: 'USD',
      },
    });
    supplierId = supplier.id;
  });

  function invoiceData(docNo: string) {
    return {
      docNo,
      supplierId,
      invoiceDate: new Date('2026-01-10T00:00:00Z'),
      currency: 'USD',
      fxRate: '1',
      subtotal: '0',
      total: '0',
      totalBase: '0',
    };
  }

  it('rejects a duplicate docNo', async () => {
    await prisma.purchaseInvoice.create({ data: invoiceData('PUR-2026-000001') });

    const duplicate = prisma.purchaseInvoice.create({
      data: invoiceData('PUR-2026-000001'),
    });
    await expect(duplicate).rejects.toMatchObject({ code: 'P2002' });
    await expect(duplicate).rejects.toThrow(/doc_no/);
  });

  it('rejects a non-positive line quantity in the database', async () => {
    const invoice = await prisma.purchaseInvoice.create({
      data: invoiceData('PUR-2026-000002'),
    });
    const line = (lineNo: number, quantity: string) => ({
      invoiceId: invoice.id,
      lineNo,
      itemId: '0190f0aa-0000-7000-8000-0000000000dd',
      itemSku: 'SKU-1',
      itemName: 'Item one',
      unitCode: 'KG',
      quantity,
      unitPrice: '10',
      lineTotal: '0',
      unitCostBase: '0',
    });

    const zero = prisma.purchaseInvoiceLine.create({ data: line(1, '0') });
    await expect(zero).rejects.toThrow(/quantity_positive/);
    await expect(
      prisma.purchaseInvoiceLine.create({ data: line(2, '-1.5') }),
    ).rejects.toThrow(/quantity_positive/);

    // A positive quantity on the same invoice is accepted.
    const ok = await prisma.purchaseInvoiceLine.create({
      data: line(3, '1.5'),
    });
    expect(ok.quantity.toString()).toBe('1.5');
  });

  it('keeps one line number per invoice', async () => {
    const invoice = await prisma.purchaseInvoice.create({
      data: invoiceData('PUR-2026-000003'),
    });
    const base = {
      invoiceId: invoice.id,
      itemId: '0190f0aa-0000-7000-8000-0000000000dd',
      itemSku: 'SKU-1',
      itemName: 'Item one',
      unitCode: 'KG',
      quantity: '1',
      unitPrice: '1',
      lineTotal: '1',
      unitCostBase: '1',
    };
    await prisma.purchaseInvoiceLine.create({ data: { ...base, lineNo: 1 } });
    await expect(
      prisma.purchaseInvoiceLine.create({ data: { ...base, lineNo: 1 } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('rejects a non-positive payment amount and a non-positive fx rate', async () => {
    await expect(
      prisma.supplierPayment.create({
        data: {
          docNo: 'SPY-2026-000001',
          supplierId,
          paymentDate: new Date('2026-01-10T00:00:00Z'),
          tenderCurrency: 'USD',
          tenderAmount: '0',
          fxRate: '1',
          baseAmount: '1',
          settleCurrency: 'USD',
          settleAmount: '1',
          method: 'CASH',
        },
      }),
    ).rejects.toThrow(/tender_amount_positive/);

    await expect(
      prisma.supplierPayment.create({
        data: {
          docNo: 'SPY-2026-000002',
          supplierId,
          paymentDate: new Date('2026-01-10T00:00:00Z'),
          tenderCurrency: 'USD',
          tenderAmount: '1',
          fxRate: '0',
          baseAmount: '1',
          settleCurrency: 'USD',
          settleAmount: '1',
          method: 'CASH',
        },
      }),
    ).rejects.toThrow(/fx_rate_positive/);
  });
});
