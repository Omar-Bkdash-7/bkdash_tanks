import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  newEventId,
  type InventoryMovementsAppliedData,
  type InventoryMovementsRejectedData,
  type InvoiceSnapshot,
} from '@bkdash/contracts';
import { configureMoney, decimalOf } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { InvoiceService } from '../src/invoices/invoice.service.js';
import { InvoiceSagaService } from '../src/invoices/invoice-saga.service.js';
import { OrderService } from '../src/orders/order.service.js';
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
 * M4.7.2 verification of docs/tasks/m4.md (flow 1 steps 3 to 5): inventory's
 * answer ends the saga — costs stored, CONFIRMED and one ledger entry on
 * `applied`; REJECTED with the reasons, `invoicedQty` and the order status
 * rolled back on `rejected`; a reply delivered twice changes nothing; and the
 * monitor republishes an invoice stuck in CONFIRMING exactly once per window.
 */
describe('invoice saga finalize and monitor (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let invoices: InvoiceService;
  let orders: OrderService;
  let saga: InvoiceSagaService;
  let postgres: StartedPostgres;

  let customerId: string;
  let deliveryCustomerId: string;
  let itemAId: string;
  let itemBId: string;

  const items = new Map<string, OrderItemOutcome>();
  const resolver: OrderItemsResolver = {
    resolve: (itemId: string) =>
      Promise.resolve(items.get(itemId) ?? { ok: false, reason: 'not_found' }),
  };

  const baseMessage = () => ({ actor: ACTOR, invoiceDate: TODAY });

  const invoiceRow = (invoiceId: string) =>
    prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });

  const ledgerOf = (invoiceId: string) =>
    prisma.customerLedgerEntry.findMany({
      where: { sourceType: 'SALES_INVOICE', sourceId: invoiceId },
    });

  const eventsOf = (invoiceId: string, type: string) =>
    prisma.outboxEvent.findMany({
      where: { aggregateId: invoiceId, type },
      orderBy: { occurredAt: 'asc' },
    });

  const history = (entityType: string, entityId: string) =>
    prisma.statusHistory.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: 'asc' },
    });

  /** An inventory reply for every line of the invoice, at a known cost. */
  function applied(
    invoice: InvoiceSnapshot,
    unitCostBase: string,
  ): InventoryMovementsAppliedData {
    const lines = invoice.lines.map((line) => ({
      lineId: line.lineId,
      itemId: line.itemId,
      quantity: decimalOf(line.quantity).negated().toString(),
      unitCostBase,
      valueBase: decimalOf(line.quantity)
        .times(unitCostBase)
        .negated()
        .toString(),
    }));
    return {
      sourceType: 'SALES_INVOICE',
      sourceId: invoice.invoiceId,
      lines,
      totalValueBase: lines
        .reduce((sum, line) => sum.plus(line.valueBase), decimalOf(0))
        .toString(),
    };
  }

  async function applyReply(data: InventoryMovementsAppliedData): Promise<void> {
    await prisma.$transaction((tx) =>
      saga.applyApplied(tx, data, { correlationId: newEventId() }),
    );
  }

  async function confirmedInvoice(
    customer: string,
    lines: Array<{ itemId: string; quantity: string }> = [
      { itemId: itemAId, quantity: '2' },
    ],
  ): Promise<InvoiceSnapshot> {
    const created = await invoices.create({
      ...baseMessage(),
      customerId: customer,
      currency: 'SYP',
      lines,
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: created.invoice.invoiceId,
      idempotencyKey: `saga-${created.invoice.invoiceId}`,
    });
    if (!confirmed.ok) {
      throw new Error(`confirm failed: ${confirmed.reason}`);
    }
    return confirmed.invoice;
  }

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
    orders = new OrderService({
      prisma,
      outbox,
      items: resolver,
      timeZone: 'Asia/Damascus',
    });
    invoices = new InvoiceService({
      prisma,
      outbox,
      items: resolver,
      timeZone: 'Asia/Damascus',
    });
    saga = new InvoiceSagaService({ prisma, outbox });

    itemAId = '0190f0aa-0000-7000-8000-0000000a0001';
    itemBId = '0190f0aa-0000-7000-8000-0000000b0002';
    for (const [itemId, sku, name] of [
      [itemAId, 'A-100', 'Water 0.5L'],
      [itemBId, 'B-200', 'Water 1.5L'],
    ] as const) {
      items.set(itemId, {
        ok: true,
        item: { itemId, sku, name, unitCode: 'CARTON' },
      });
    }

    const retail = await prisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
    });
    await prisma.priceListItem.createMany({
      data: [
        {
          priceListId: retail.id,
          itemId: itemAId,
          itemSku: 'A-100',
          itemName: 'Water 0.5L',
          currency: 'SYP',
          minQty: '1',
          unitPrice: '12000',
        },
        {
          priceListId: retail.id,
          itemId: itemBId,
          itemSku: 'B-200',
          itemName: 'Water 1.5L',
          currency: 'SYP',
          minQty: '1',
          unitPrice: '5000',
        },
      ],
    });

    const customer = await prisma.customer.create({
      data: {
        code: 'C-0001',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Al Noor Trading',
        priceListId: retail.id,
      },
    });
    customerId = customer.id;

    const deliveryCustomer = await prisma.customer.create({
      data: {
        code: 'C-0002',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Homs Market',
        priceListId: retail.id,
      },
    });
    deliveryCustomerId = deliveryCustomer.id;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('confirms the invoice with inventory costs and one ledger entry', async () => {
    const invoice = await confirmedInvoice(customerId);
    await applyReply(applied(invoice, '3000'));

    const row = await invoiceRow(invoice.invoiceId);
    expect(row.status).toBe('CONFIRMED');
    expect(row.cogsBase?.toString()).toBe('6000');
    expect(row.lines[0]?.unitCostBase?.toString()).toBe('3000');

    const ledger = await ledgerOf(invoice.invoiceId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      customerId,
      currency: 'SYP',
      entryType: 'INVOICE',
      sourceType: 'SALES_INVOICE',
      idempotencyKey: `SALES_INVOICE:${invoice.invoiceId}:INVOICE`,
    });
    expect(ledger[0]?.amount.toString()).toBe('24000');
    expect(ledger[0]?.baseAmount.toString()).toBe('24000');
    expect(ledger[0]?.businessDate.toISOString().slice(0, 10)).toBe(TODAY);

    const confirmedEvents = await eventsOf(
      invoice.invoiceId,
      SALES_INVOICE_CONFIRMED_EVENT,
    );
    expect(confirmedEvents).toHaveLength(1);
    expect(confirmedEvents[0]?.payload).toMatchObject({
      invoiceId: invoice.invoiceId,
      customerId,
      currency: 'SYP',
      businessDate: TODAY,
      total: '24000',
      totalBase: '24000',
      cogsBase: '6000',
    });

    expect(
      (await history('Invoice', invoice.invoiceId)).map((row) => row.toStatus),
    ).toEqual(['DRAFT', 'CONFIRMING', 'CONFIRMED']);
  });

  it('ignores a reply delivered twice', async () => {
    const invoice = await confirmedInvoice(customerId);
    const reply = applied(invoice, '2500');
    await applyReply(reply);
    await applyReply(reply);

    expect(await ledgerOf(invoice.invoiceId)).toHaveLength(1);
    expect(
      await eventsOf(invoice.invoiceId, SALES_INVOICE_CONFIRMED_EVENT),
    ).toHaveLength(1);
    expect((await invoiceRow(invoice.invoiceId)).cogsBase?.toString()).toBe(
      '5000',
    );
    expect(
      (await history('Invoice', invoice.invoiceId)).map((row) => row.toStatus),
    ).toEqual(['DRAFT', 'CONFIRMING', 'CONFIRMED']);
  });

  it('rejects the invoice, rolls the order back and writes no debt', async () => {
    const draft = await orders.create({
      actor: ACTOR,
      source: 'STAFF',
      customerId: deliveryCustomerId,
      currency: 'SYP',
      orderDate: TODAY,
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Mezzeh, Damascus',
      lines: [
        { itemId: itemAId, quantity: '4' },
        { itemId: itemBId, quantity: '2' },
      ],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    await orders.confirm({ actor: ACTOR, orderId: draft.order.orderId });

    const created = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: created.invoice.invoiceId,
      idempotencyKey: 'saga-rejected-0001',
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.invoice.deliveryStatus).toBe('PENDING');

    // The confirmation already advanced the order's progress.
    let order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });
    expect(order.status).toBe('INVOICED');

    const rejection: InventoryMovementsRejectedData = {
      sourceType: 'SALES_INVOICE',
      sourceId: created.invoice.invoiceId,
      reasons: [{ itemId: itemAId, requested: '4', available: '1' }],
    };
    await prisma.$transaction((tx) => saga.applyRejected(tx, rejection));

    const row = await invoiceRow(created.invoice.invoiceId);
    expect(row.status).toBe('REJECTED');
    expect(row.stockError).toContain(itemAId);
    expect(row.deliveryStatus).toBe('NOT_REQUIRED');
    expect(await ledgerOf(created.invoice.invoiceId)).toHaveLength(0);
    expect(
      await eventsOf(created.invoice.invoiceId, SALES_INVOICE_CONFIRMED_EVENT),
    ).toHaveLength(0);

    order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });
    expect(order.status).toBe('CONFIRMED');
    expect(order.lines.map((line) => line.invoicedQty.toString())).toEqual([
      '0',
      '0',
    ]);
    expect(
      (await history('SalesOrder', draft.order.orderId)).map(
        (row) => row.toStatus,
      ),
    ).toEqual(['DRAFT', 'CONFIRMED', 'INVOICED', 'CONFIRMED']);
    expect(
      (await history('Invoice', created.invoice.invoiceId)).map(
        (row) => row.toStatus,
      ),
    ).toEqual(['DRAFT', 'CONFIRMING', 'REJECTED']);
  });

  it('republishes a stuck invoice once per window', async () => {
    const invoice = await confirmedInvoice(customerId, [
      { itemId: itemBId, quantity: '3' },
    ]);
    // Stuck for longer than the monitor's window.
    await prisma.$executeRawUnsafe(
      `UPDATE invoices SET confirmed_at = now() - interval '10 minutes',
                          updated_at = now() - interval '10 minutes'
        WHERE id = $1::uuid`,
      invoice.invoiceId,
    );

    const first = await saga.monitor({ olderThanMinutes: 5, limit: 10 });
    expect(first).toEqual({
      ok: true,
      examined: 1,
      republished: [
        { invoiceId: invoice.invoiceId, invoiceNo: invoice.invoiceNo },
      ],
    });

    const submitted = await eventsOf(
      invoice.invoiceId,
      SALES_INVOICE_SUBMITTED_EVENT,
    );
    expect(submitted).toHaveLength(2);
    expect(submitted[0]?.id).not.toBe(submitted[1]?.id);
    expect(submitted[1]?.payload).toEqual(submitted[0]?.payload);
    expect(submitted[1]?.payload).toMatchObject({
      idempotencyKey: `INVOICE:${invoice.invoiceId}`,
    });
    // The invoice is still CONFIRMING: nothing was finalized by the monitor.
    expect((await invoiceRow(invoice.invoiceId)).status).toBe('CONFIRMING');
    expect(await ledgerOf(invoice.invoiceId)).toHaveLength(0);

    // The monitor's own history row is the throttle.
    const second = await saga.monitor({ olderThanMinutes: 5, limit: 10 });
    expect(second).toEqual({ ok: true, examined: 0, republished: [] });
    expect(
      (await history('Invoice', invoice.invoiceId)).filter(
        (row) =>
          row.fromStatus === 'CONFIRMING' && row.toStatus === 'CONFIRMING',
      ),
    ).toHaveLength(1);
  });
});
