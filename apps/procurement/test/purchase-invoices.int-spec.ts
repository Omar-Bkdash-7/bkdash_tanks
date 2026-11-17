import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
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

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const ITEM_A = '0190f0aa-0000-7000-8000-00000000000a';
const ITEM_B = '0190f0aa-0000-7000-8000-00000000000b';
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.7 verification (docs/tasks/m2.md, flow 2 of 13-flows.md): the draft and
 * its snapshots, the confirmation transaction (status + ledger + event),
 * the reversals of cancel, PUR numbering, and `unitCostBase` for an invoice in
 * the secondary currency.
 */
describe('purchase invoices (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let service: PurchaseInvoicesService;
  let supplierId: string;

  const catalogue = new Map<string, ResolvedItem>([
    [
      ITEM_A,
      { itemId: ITEM_A, sku: 'SKU-A', name: 'Item A', unitCode: 'KG' },
    ],
    [
      ITEM_B,
      { itemId: ITEM_B, sku: 'SKU-B', name: 'Item B', unitCode: 'PCS' },
    ],
  ]);
  const resolver: ItemsResolver = {
    async resolve(itemId: string) {
      return catalogue.get(itemId) ?? null;
    },
  };

  beforeAll(async () => {
    // USD is the secondary currency of these tests: 2 decimals. IQD the base.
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
    service = new PurchaseInvoicesService({
      prisma,
      outbox: new OutboxService(),
      items: resolver,
    });

    const supplier = await prisma.supplier.create({
      data: { code: 'SUP-INV', name: 'Invoice supplier' },
    });
    supplierId = supplier.id;
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  let seq = 0;
  /** A USD invoice at the design's example rate (1 USD = 1,500 IQD). */
  function createMessage(overrides: Record<string, unknown> = {}) {
    seq += 1;
    return {
      actor: ACTOR,
      supplierId,
      supplierInvoiceNo: `SUP-INV-${seq}`,
      invoiceDate: '2026-01-15',
      currency: 'USD',
      fxRate: '1500',
      lines: [
        {
          itemId: ITEM_A,
          quantity: '10',
          unitPrice: '100',
          discountAmount: '100',
        },
      ],
      ...overrides,
    };
  }

  async function created(overrides: Record<string, unknown> = {}) {
    const response = await service.create(createMessage(overrides) as never);
    if (!response.ok) {
      throw new Error(`create failed: ${response.reason}`);
    }
    return response.invoice;
  }

  it('creates a draft with the item snapshot, PUR numbering and the totals', async () => {
    const invoice = await created();

    expect(invoice.status).toBe('DRAFT');
    expect(invoice.inventoryStatus).toBe('NOT_REQUIRED');
    expect(invoice.docNo).toMatch(/^PUR-2026-\d{6}$/);
    expect(invoice.subtotal).toBe('900');
    expect(invoice.total).toBe('900');
    // 900 USD x 1,500 = 1,350,000 IQD.
    expect(invoice.totalBase).toBe('1350000');
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.lines[0]).toMatchObject({
      lineNo: 1,
      itemId: ITEM_A,
      itemSku: 'SKU-A',
      itemName: 'Item A',
      unitCode: 'KG',
      quantity: '10',
      unitPrice: '100',
      discountAmount: '100',
      lineTotal: '900',
      // (900 / 10) x 1,500 = 135,000 IQD per kg.
      unitCostBase: '135000',
    });

    const second = await created();
    expect(second.docNo).not.toBe(invoice.docNo);
  });

  it('adds the tax to the total without touching the line cost', async () => {
    const invoice = await created({ taxAmount: '50' });
    expect(invoice.subtotal).toBe('900');
    expect(invoice.taxAmount).toBe('50');
    expect(invoice.total).toBe('950');
    expect(invoice.totalBase).toBe('1425000');
    expect(invoice.lines[0].unitCostBase).toBe('135000');
  });

  it('refuses an unknown item and a currency outside the configured pair', async () => {
    const unknown = await service.create(
      createMessage({
        lines: [{ itemId: '0190f0aa-0000-7000-8000-0000000000ff', quantity: '1', unitPrice: '1' }],
      }) as never,
    );
    expect(unknown).toEqual({
      ok: false,
      reason: 'unknown_item',
      itemIds: ['0190f0aa-0000-7000-8000-0000000000ff'],
    });

    const currency = await service.create(
      createMessage({ currency: 'EUR' }) as never,
    );
    expect(currency).toEqual({ ok: false, reason: 'invalid_currency' });
  });

  it('confirms in one transaction: status, ledger entry and event', async () => {
    const invoice = await created();

    const response = await service.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.invoice.status).toBe('CONFIRMED');
    expect(response.invoice.inventoryStatus).toBe('PENDING');
    expect(response.invoice.confirmedAt).not.toBeNull();

    const entry = await prisma.supplierLedgerEntry.findUniqueOrThrow({
      where: { idempotencyKey: `PURCHASE_INVOICE:${invoice.invoiceId}:INVOICE` },
    });
    expect(entry.entryType).toBe('INVOICE');
    expect(entry.amount.toString()).toBe('900');
    expect(entry.baseAmount.toString()).toBe('1350000');
    expect(entry.currency).toBe('USD');
    expect(entry.supplierId).toBe(supplierId);

    const events = await prisma.outboxEvent.findMany({
      where: {
        type: PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
        aggregateId: invoice.invoiceId,
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      invoiceId: invoice.invoiceId,
      supplierId,
      currency: 'USD',
      fxRate: '1500',
      total: '900',
      totalBase: '1350000',
      businessDate: '2026-01-15',
      lines: [
        {
          lineId: invoice.lines[0].lineId,
          itemId: ITEM_A,
          quantity: '10',
          unitCostBase: '135000',
        },
      ],
    });

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'PurchaseInvoice', entityId: invoice.invoiceId },
    });
    expect(history.map((row) => [row.fromStatus, row.toStatus])).toEqual([
      ['DRAFT', 'CONFIRMED'],
    ]);
  });

  it('refuses a second confirmation and writes nothing', async () => {
    const invoice = await created();
    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });

    const again = await service.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(again).toEqual({ ok: false, reason: 'not_draft' });

    expect(
      await prisma.supplierLedgerEntry.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(1);
    expect(
      await prisma.outboxEvent.count({
        where: { aggregateId: invoice.invoiceId },
      }),
    ).toBe(1);
  });

  it('rolls the whole confirmation back when the outbox write fails', async () => {
    const invoice = await created();
    const failing = new PurchaseInvoicesService({
      prisma,
      outbox: {
        add: async () => {
          throw new Error('outbox down');
        },
      } as unknown as OutboxService,
      items: resolver,
    });

    await expect(
      failing.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId }),
    ).rejects.toThrow(/outbox down/);

    const row = await prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoice.invoiceId },
    });
    expect(row.status).toBe('DRAFT');
    expect(row.inventoryStatus).toBe('NOT_REQUIRED');
    expect(
      await prisma.supplierLedgerEntry.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(0);
    expect(
      await prisma.outboxEvent.count({
        where: { aggregateId: invoice.invoiceId },
      }),
    ).toBe(0);
  });

  it('refuses a stale expectedVersion', async () => {
    const invoice = await created();
    const stale = await service.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      expectedVersion: invoice.version + 5,
    });
    expect(stale).toEqual({ ok: false, reason: 'version_conflict' });
    expect(
      await prisma.supplierLedgerEntry.count({
        where: { sourceId: invoice.invoiceId },
      }),
    ).toBe(0);
  });

  it('cancels with a reversing entry and the cancelled event', async () => {
    const invoice = await created();
    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });

    const response = await service.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'wrong supplier',
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.invoice.status).toBe('CANCELLED');
    expect(response.invoice.cancelReason).toBe('wrong supplier');

    const entries = await prisma.supplierLedgerEntry.findMany({
      where: { sourceId: invoice.invoiceId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries[1].entryType).toBe('INVOICE_CANCEL');
    expect(entries[1].amount.toString()).toBe('-900');
    expect(entries[1].baseAmount.toString()).toBe('-1350000');
    expect(entries[1].reversalOfId).toBe(entries[0].id);

    const events = await prisma.outboxEvent.findMany({
      where: {
        type: PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
        aggregateId: invoice.invoiceId,
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toEqual({
      invoiceId: invoice.invoiceId,
      reason: 'wrong supplier',
    });

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'PurchaseInvoice', entityId: invoice.invoiceId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((row) => [row.fromStatus, row.toStatus])).toEqual([
      ['DRAFT', 'CONFIRMED'],
      ['CONFIRMED', 'CANCELLED'],
    ]);

    const again = await service.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(again).toEqual({ ok: false, reason: 'not_confirmed' });
  });

  it('refuses to cancel an invoice with an active payment allocation', async () => {
    const invoice = await created();
    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });

    const payment = await prisma.supplierPayment.create({
      data: {
        docNo: 'SPY-2026-900001',
        supplierId,
        paymentDate: new Date('2026-01-20T00:00:00Z'),
        tenderCurrency: 'USD',
        tenderAmount: '100',
        fxRate: '1500',
        baseAmount: '150000',
        settleCurrency: 'USD',
        settleAmount: '100',
        method: 'CASH',
      },
    });
    await prisma.supplierPaymentAllocation.create({
      data: {
        paymentId: payment.id,
        invoiceId: invoice.invoiceId,
        amount: '100',
      },
    });

    const response = await service.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(response).toEqual({ ok: false, reason: 'payments_allocated' });
  });

  it('updates a draft wholesale and re-prices it, but never a confirmed one', async () => {
    const invoice = await created();

    const updated = await service.update({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      lines: [
        { itemId: ITEM_B, quantity: '4', unitPrice: '25' },
        { itemId: ITEM_A, quantity: '2', unitPrice: '10' },
      ],
      taxAmount: '0',
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.invoice.lines).toHaveLength(2);
    expect(updated.invoice.lines[1].itemSku).toBe('SKU-A');
    expect(updated.invoice.subtotal).toBe('120');
    expect(updated.invoice.totalBase).toBe('180000');
    expect(updated.invoice.version).toBe(invoice.version + 1);

    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });
    const afterConfirm = await service.update({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      note: 'too late',
    });
    expect(afterConfirm).toEqual({ ok: false, reason: 'not_draft' });
  });

  it('serialises two concurrent draft updates instead of losing one', async () => {
    const invoice = await created();
    expect(invoice.version).toBe(1);

    // Same expectedVersion: exactly one writer may win, the other must be told
    // its snapshot is stale rather than overwriting the winner silently.
    const race = await Promise.all([
      service.update({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        expectedVersion: 1,
        note: 'first writer',
      }),
      service.update({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        expectedVersion: 1,
        note: 'second writer',
      }),
    ]);
    const winners = race.filter((response) => response.ok);
    const losers = race.filter((response) => !response.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toEqual([{ ok: false, reason: 'version_conflict' }]);

    const afterRace = await prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoice.invoiceId },
    });
    expect(afterRace.version).toBe(2);
    expect(afterRace.note).toBe('first writer');
    expect(winners[0].ok && winners[0].invoice.note).toBe('first writer');

    // Without expectedVersion both writes are legitimate, but they must still
    // stack: each re-reads the row under the lock, so neither overwrites the
    // other's work and the version advances by two.
    const both = await Promise.all([
      service.update({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        note: 'first writer',
        taxAmount: '10',
      }),
      service.update({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        taxAmount: '20',
      }),
    ]);
    expect(both.every((response) => response.ok)).toBe(true);

    const afterBoth = await prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoice.invoiceId },
      include: { lines: true },
    });
    expect(afterBoth.version).toBe(4);
    // The tax comes from whichever transaction ran second; the note from the
    // first one must survive — the second update never mentions it.
    expect(afterBoth.note).toBe('first writer');
    expect(['10', '20']).toContain(afterBoth.taxAmount.toString());
    // The total follows the stored tax, never a stale pre-lock snapshot.
    expect(afterBoth.total.toString()).toBe(
      (900 + Number(afterBoth.taxAmount)).toString(),
    );
    expect(afterBoth.lines).toHaveLength(1);
  });

  it('retries a FAILED invoice and refuses a retry when nothing failed', async () => {
    const invoice = await created();
    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });
    await prisma.purchaseInvoice.update({
      where: { id: invoice.invoiceId },
      data: {
        inventoryStatus: 'FAILED',
        inventoryError: 'item requested 9, available 0',
      },
    });

    const retried = await service.retry({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.invoice.inventoryStatus).toBe('PENDING');
    expect(retried.invoice.inventoryError).toBeNull();

    // A second retry is refused: PENDING is not FAILED.
    const again = await service.retry({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
    });
    expect(again).toEqual({ ok: false, reason: 'not_failed' });

    const replays = await prisma.outboxEvent.count({
      where: {
        type: PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
        aggregateId: invoice.invoiceId,
      },
    });
    expect(replays).toBe(2);
  });

  it('lists invoices by status, supplier and date range', async () => {
    const invoice = await created({ invoiceDate: '2026-03-01' });
    await service.confirm({ actor: ACTOR, invoiceId: invoice.invoiceId });

    const pending = await service.list({
      supplierId,
      status: 'CONFIRMED',
      inventoryStatus: 'PENDING',
      limit: 100,
      offset: 0,
    });
    expect(pending.invoices.every((row) => row.status === 'CONFIRMED')).toBe(true);
    expect(pending.invoices.map((row) => row.invoiceId)).toContain(
      invoice.invoiceId,
    );

    const march = await service.list({
      from: '2026-03-01',
      to: '2026-03-31',
      limit: 100,
      offset: 0,
    });
    expect(march.total).toBe(1);
    expect(march.invoices[0].invoiceId).toBe(invoice.invoiceId);

    const empty = await service.list({
      from: '2027-01-01',
      limit: 100,
      offset: 0,
    });
    expect(empty.total).toBe(0);
  });
});
