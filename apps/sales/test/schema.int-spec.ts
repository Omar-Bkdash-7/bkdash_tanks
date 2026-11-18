import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const appDir = path.join(repoRoot, 'apps', 'sales');

/**
 * M4.1 verification of docs/tasks/m4.md: the sales migration applies to an
 * empty database, the seed is repeatable, and the design's partial unique
 * index allows exactly one default price list.
 */
describe('sales schema (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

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
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  function seed() {
    return spawnSync(process.execPath, ['prisma/seed.mjs'], {
      cwd: appDir,
      env: { ...process.env, DATABASE_URL: postgres.url },
      encoding: 'utf8',
    });
  }

  it('creates the domain and the shared structural tables', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tables = rows.map((row) => row.table_name);
    for (const table of [
      'customers',
      'price_lists',
      'price_list_items',
      'sales_orders',
      'sales_order_lines',
      'invoices',
      'invoice_lines',
      'payments',
      'payment_allocations',
      'sales_returns',
      'sales_return_lines',
      'customer_ledger_entries',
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

  it('seeds the WALKIN customer and two price lists, repeatably', async () => {
    const first = seed();
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('WALKIN created');

    const lists = await prisma.priceList.findMany({ orderBy: { code: 'asc' } });
    expect(lists.map((list) => list.code)).toEqual(['RETAIL', 'WHOLESALE']);
    const defaults = lists.filter((list) => list.isDefault);
    expect(defaults.map((list) => list.code)).toEqual(['RETAIL']);

    const walkin = await prisma.customer.findUniqueOrThrow({
      where: { code: 'WALKIN' },
    });
    expect(walkin.type).toBe('WALK_IN');
    expect(walkin.status).toBe('ACTIVE');
    expect(walkin.creditLimitBase?.toString()).toBe('0');
    expect(walkin.priceListId).toBe(defaults[0].id);

    // The second run changes nothing: not a row, not the operator's edits.
    const renamed = await prisma.priceList.update({
      where: { code: 'WHOLESALE' },
      data: { name: 'Wholesale (edited)' },
    });
    const second = seed();
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('already present');
    expect(await prisma.priceList.count()).toBe(2);
    expect(await prisma.customer.count()).toBe(1);
    expect(
      await prisma.priceList.findUniqueOrThrow({ where: { code: 'WHOLESALE' } }),
    ).toMatchObject({ name: renamed.name });
  });

  it('allows one default price list and rejects a second', async () => {
    const second = prisma.priceList.create({
      data: { code: 'SPECIAL', name: 'Special', isDefault: true },
    });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
    await expect(second).rejects.toThrow(/price_lists_one_default/);

    // The index is partial: a second non-default list is fine.
    const special = await prisma.priceList.create({
      data: { code: 'SPECIAL', name: 'Special' },
    });
    expect(special.isDefault).toBe(false);
  });

  it('rejects a returned quantity above the sold quantity in the database', async () => {
    const walkin = await prisma.customer.findUniqueOrThrow({
      where: { code: 'WALKIN' },
    });
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNo: 'INV-2026-000001',
        customerId: walkin.id,
        customerName: 'Walk-in customer',
        currency: 'USD',
        fxRate: '15000',
        invoiceDate: new Date('2026-11-18'),
        deliveryMethod: 'PICKUP',
        subtotal: '20',
        total: '20',
        totalBase: '300000',
      },
    });

    const line = (returnedQty: string) => ({
      invoiceId: invoice.id,
      lineNo: 1,
      itemId: '0190f0aa-0000-7000-8000-0000000000e1',
      itemSku: 'TANK-1000',
      itemName: 'Tank 1000 L',
      unitCode: 'PCS',
      quantity: '2',
      unitPrice: '10',
      lineTotal: '20',
      returnedQty,
    });

    await expect(
      prisma.invoiceLine.create({ data: line('3') }),
    ).rejects.toThrow(/invoice_lines_returned_qty_range/);

    const ok = await prisma.invoiceLine.create({ data: line('1') });
    expect(ok.returnedQty.toString()).toBe('1');
  });
});
