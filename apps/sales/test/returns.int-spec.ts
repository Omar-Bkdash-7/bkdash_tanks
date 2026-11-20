import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
  newEventId,
  type InventoryMovementsAppliedData,
  type InvoiceSnapshot,
} from '@bkdash/contracts';
import { configureMoney, decimalOf } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { InvoiceService } from '../src/invoices/invoice.service.js';
import { InvoiceSagaService } from '../src/invoices/invoice-saga.service.js';
import { CustomerPaymentsService } from '../src/payments/customer-payments.service.js';
import { ReturnService } from '../src/returns/return.service.js';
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
 * M4.9 verification of docs/tasks/m4.md (08-sales.md rules 4 and 5):
 * a return credits the customer in the invoice currency, moves `returnedQty`
 * and asks inventory for its `RESTOCK` lines only; a return larger than what
 * was sold (or than what is left) is refused; cancelling a confirmed invoice
 * writes the reversing entry and the restock event, and is refused while a
 * payment is allocated or a return exists — so the balance and the receivable
 * come back to what they were only when nothing else claims the invoice.
 */
describe('sales returns and invoice cancellation (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let invoices: InvoiceService;
  let saga: InvoiceSagaService;
  let returns: ReturnService;
  let payments: CustomerPaymentsService;
  let postgres: StartedPostgres;

  let customerId: string;
  let priceListId: string;
  let itemAId: string;
  let itemBId: string;

  const items = new Map<string, OrderItemOutcome>();
  const resolver: OrderItemsResolver = {
    resolve: (itemId: string) =>
      Promise.resolve(items.get(itemId) ?? { ok: false, reason: 'not_found' }),
  };

  const invoiceRow = (invoiceId: string) =>
    prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });

  const ledgerOf = (customer: string) =>
    prisma.customerLedgerEntry.findMany({
      where: { customerId: customer },
      orderBy: { occurredAt: 'asc' },
    });

  const eventsOf = (aggregateId: string, type: string) =>
    prisma.outboxEvent.findMany({
      where: { aggregateId, type },
      orderBy: { occurredAt: 'asc' },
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

  /** Creates, confirms and finalizes an invoice, so it carries costs. */
  async function confirmedInvoice(
    customer: string,
    lines: Array<{ itemId: string; quantity: string }>,
    unitCostBase = '3000',
  ): Promise<InvoiceSnapshot> {
    const created = await invoices.create({
      actor: ACTOR,
      invoiceDate: TODAY,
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
      idempotencyKey: `returns-${created.invoice.invoiceId}`,
    });
    if (!confirmed.ok) {
      throw new Error(`confirm failed: ${confirmed.reason}`);
    }
    const reply = applied(confirmed.invoice, unitCostBase);
    await prisma.$transaction((tx) =>
      saga.applyApplied(tx, reply, { correlationId: newEventId() }),
    );
    // The test reads the line costs, so it asks for the claim that unlocks
    // them (M4.11: `costs:read` shapes the snapshot).
    const reread = await invoices.get({
      invoiceId: confirmed.invoice.invoiceId,
      permissions: ['costs:read'],
    });
    if (!reread.ok) {
      throw new Error('the invoice vanished');
    }
    return reread.invoice;
  }

  async function newCustomer(code: string, name: string): Promise<string> {
    const customer = await prisma.customer.create({
      data: {
        code,
        type: 'RETAIL',
        status: 'ACTIVE',
        name,
        priceListId,
      },
      select: { id: true },
    });
    return customer.id;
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
    invoices = new InvoiceService({
      prisma,
      outbox,
      items: resolver,
      timeZone: 'Asia/Damascus',
    });
    saga = new InvoiceSagaService({ prisma, outbox });
    returns = new ReturnService({
      prisma,
      outbox,
      timeZone: 'Asia/Damascus',
    });
    payments = new CustomerPaymentsService({
      prisma,
      outbox,
      timeZone: 'Asia/Damascus',
    });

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
    priceListId = retail.id;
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

    customerId = await newCustomer('C-0001', 'Al Noor Trading');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('returns goods with a condition, credits the customer and asks inventory for the restock only', async () => {
    const invoice = await confirmedInvoice(customerId, [
      { itemId: itemAId, quantity: '4' },
      { itemId: itemBId, quantity: '2' },
    ]);
    const [lineA, lineB] = invoice.lines;
    expect(lineA?.unitCostBase).toBe('3000');

    const result = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'two cartons came back',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: lineA!.lineId, quantity: '1', condition: 'RESTOCK' },
        { invoiceLineId: lineB!.lineId, quantity: '1', condition: 'SCRAP' },
      ],
      idempotencyKey: 'return-scenario-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 1 x 12000 + 1 x 5000, in the invoice currency.
    expect(result.salesReturn).toMatchObject({
      invoiceId: invoice.invoiceId,
      customerId,
      status: 'CONFIRMED',
      inventoryStatus: 'PENDING',
      currency: 'SYP',
      fxRate: '1',
      total: '17000',
      totalBase: '17000',
      returnDate: '2026-03-05',
    });
    expect(result.salesReturn.returnNo).toMatch(/^RET-\d{4}-\d{6}$/);
    expect(
      result.salesReturn.lines.map((line) => line.condition),
    ).toEqual(['RESTOCK', 'SCRAP']);

    const row = await invoiceRow(invoice.invoiceId);
    expect(row.lines.map((line) => line.returnedQty.toString())).toEqual([
      '1',
      '1',
    ]);

    const ledger = await ledgerOf(customerId);
    const credit = ledger.filter((entry) => entry.entryType === 'RETURN_CREDIT');
    expect(credit).toHaveLength(1);
    expect(credit[0]).toMatchObject({
      currency: 'SYP',
      sourceType: 'SALES_RETURN',
      sourceId: result.salesReturn.returnId,
      idempotencyKey: `SALES_RETURN:${result.salesReturn.returnId}:CREDIT`,
    });
    expect(credit[0]?.amount.toString()).toBe('-17000');
    expect(credit[0]?.businessDate.toISOString().slice(0, 10)).toBe(
      '2026-03-05',
    );
    // Invoice 58000 owed, 17000 credited.
    const balance = ledger.reduce(
      (sum, entry) => sum.plus(entry.amount.toString()),
      decimalOf(0),
    );
    expect(balance.toString()).toBe('41000');

    const events = await eventsOf(
      result.salesReturn.returnId,
      SALES_RETURN_CONFIRMED_EVENT,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      returnId: result.salesReturn.returnId,
      invoiceId: invoice.invoiceId,
      businessDate: '2026-03-05',
      totalBase: '17000',
      lines: [
        {
          invoiceLineId: lineA!.lineId,
          itemId: itemAId,
          quantity: '1',
          condition: 'RESTOCK',
          unitCostBase: '3000',
        },
        {
          invoiceLineId: lineB!.lineId,
          itemId: itemBId,
          quantity: '1',
          condition: 'SCRAP',
          unitCostBase: '3000',
        },
      ],
    });
  });

  it('refuses a return larger than the sold quantity and writes nothing', async () => {
    const customer = await newCustomer('C-0002', 'Homs Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;

    const result = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'too many',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: line.lineId, quantity: '3', condition: 'RESTOCK' },
      ],
      idempotencyKey: 'return-too-large',
    });
    expect(result).toEqual({ ok: false, reason: 'exceeds_sold_quantity' });

    expect(
      (await invoiceRow(invoice.invoiceId)).lines[0]?.returnedQty.toString(),
    ).toBe('0');
    expect(await prisma.salesReturn.count({ where: { invoiceId: invoice.invoiceId } }))
      .toBe(0);
    expect(
      (await ledgerOf(customer)).map((entry) => entry.entryType),
    ).toEqual(['INVOICE']);
  });

  it('counts earlier returns against what is left of the line', async () => {
    const customer = await newCustomer('C-0003', 'Latakia Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '3' },
    ]);
    const line = invoice.lines[0]!;

    const first = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'one back',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: line.lineId, quantity: '2', condition: 'RESTOCK' },
      ],
      idempotencyKey: 'return-first',
    });
    expect(first.ok).toBe(true);

    const second = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'two more',
      returnDate: '2026-03-06',
      lines: [
        { invoiceLineId: line.lineId, quantity: '2', condition: 'RESTOCK' },
      ],
      idempotencyKey: 'return-second',
    });
    expect(second).toEqual({ ok: false, reason: 'exceeds_sold_quantity' });
    expect(
      (await invoiceRow(invoice.invoiceId)).lines[0]?.returnedQty.toString(),
    ).toBe('2');
  });

  it('cancels an unpaid invoice and brings the receivable back to zero', async () => {
    const customer = await newCustomer('C-0004', 'Aleppo Supplies');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    expect((await ledgerOf(customer))[0]?.amount.toString()).toBe('24000');

    const result = await invoices.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'truck never left',
      idempotencyKey: 'cancel-scenario-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.invoice.status).toBe('CANCELLED');

    const ledger = await ledgerOf(customer);
    expect(ledger.map((entry) => entry.entryType)).toEqual([
      'INVOICE',
      'INVOICE_CANCEL',
    ]);
    expect(ledger[1]?.amount.toString()).toBe('-24000');
    expect(ledger[1]?.reversalOfId).toBe(ledger[0]?.id);
    expect(
      ledger.reduce(
        (sum, entry) => sum.plus(entry.amount.toString()),
        decimalOf(0),
      ).toString(),
    ).toBe('0');

    const events = await eventsOf(
      invoice.invoiceId,
      SALES_INVOICE_CANCELLED_EVENT,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      invoiceId: invoice.invoiceId,
      reason: 'truck never left',
      businessDate: TODAY,
      lines: [
        { itemId: itemAId, quantity: '2', unitCostBase: '3000' },
      ],
    });

    // The key replays its stored answer, and its own states stay distinct.
    const replay = await invoices.cancel({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'truck never left',
      idempotencyKey: 'cancel-scenario-1',
    });
    expect(replay).toEqual(result);
    expect(
      await invoices.cancel({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        reason: 'another reason',
        idempotencyKey: 'cancel-scenario-1',
      }),
    ).toEqual({ ok: false, reason: 'key_conflict' });
    // A cancelled invoice is not a document to cancel again.
    expect(
      await invoices.cancel({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        idempotencyKey: 'cancel-scenario-2',
      }),
    ).toEqual({ ok: false, reason: 'not_confirmed' });
  });

  it('refuses to cancel a partially paid invoice', async () => {
    const customer = await newCustomer('C-0005', 'Tartus Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);

    const paid = await payments.create({
      actor: ACTOR,
      customerId: customer,
      paymentDate: '2026-03-04',
      tenderCurrency: 'SYP',
      tenderAmount: '10000',
      settleCurrency: 'SYP',
      method: 'CASH',
    });
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.payment.allocations[0]?.invoiceId).toBe(invoice.invoiceId);

    expect(
      await invoices.cancel({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        idempotencyKey: 'cancel-paid',
      }),
    ).toEqual({ ok: false, reason: 'payments_allocated' });
    expect((await invoiceRow(invoice.invoiceId)).status).toBe('CONFIRMED');
  });

  it('refuses to cancel an invoice that has a return', async () => {
    const customer = await newCustomer('C-0006', 'Daraa Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;

    const returned = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'damaged in transit',
      returnDate: '2026-03-05',
      lines: [{ invoiceLineId: line.lineId, quantity: '1', condition: 'SCRAP' }],
      idempotencyKey: 'return-before-cancel',
    });
    expect(returned.ok).toBe(true);
    if (!returned.ok) return;
    // A scrap-only return needs no inventory answer at all.
    expect(returned.salesReturn.inventoryStatus).toBe('NOT_REQUIRED');

    expect(
      await invoices.cancel({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        idempotencyKey: 'cancel-with-return',
      }),
    ).toEqual({ ok: false, reason: 'returns_exist' });
    expect((await invoiceRow(invoice.invoiceId)).status).toBe('CONFIRMED');
  });

  it('reads a return back by id and lists it with its filters', async () => {
    const customer = await newCustomer('C-0008', 'Qamishli Market');
    const other = await newCustomer('C-0009', 'Raqqa Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;

    const created = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'one back',
      returnDate: '2026-03-07',
      lines: [
        { invoiceLineId: line.lineId, quantity: '1', condition: 'RESTOCK' },
      ],
      idempotencyKey: 'return-read-back',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // The screen that just created it reads the same document back.
    expect(
      await returns.get({ returnId: created.salesReturn.returnId }),
    ).toEqual(created);
    expect(
      await returns.get({
        returnId: created.salesReturn.returnId,
        customerId: other,
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(
      await returns.get({ returnId: '0190f0aa-0000-7000-8000-000000000000' }),
    ).toEqual({ ok: false, reason: 'not_found' });

    const byInvoice = await returns.list({
      invoiceId: invoice.invoiceId,
      limit: 50,
      offset: 0,
    });
    expect(byInvoice.total).toBe(1);
    expect(byInvoice.returns).toEqual([created.salesReturn]);

    // Filters narrow; a status that matches nothing is empty, not an error.
    expect(
      (await returns.list({ status: 'CANCELLED', limit: 50, offset: 0 })).total,
    ).toBe(0);
    const dated = await returns.list({
      customerId: customer,
      from: '2026-03-01',
      to: '2026-03-07',
      limit: 1,
      offset: 0,
    });
    expect(dated).toMatchObject({ total: 1, limit: 1, offset: 0 });
    expect(dated.returns).toHaveLength(1);
    expect(
      (
        await returns.list({
          customerId: customer,
          from: '2026-03-08',
          limit: 50,
          offset: 0,
        })
      ).total,
    ).toBe(0);
  });

  it('replays a return under its key instead of returning the goods twice', async () => {
    const customer = await newCustomer('C-0007', 'Sweida Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;
    const message = {
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'one back',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: line.lineId, quantity: '1', condition: 'RESTOCK' as const },
      ],
      idempotencyKey: 'return-replay',
    };

    const created = await returns.create(message);
    expect(created).toEqual(await returns.create(message));
    expect(await prisma.salesReturn.count({ where: { invoiceId: invoice.invoiceId } }))
      .toBe(1);
    expect(
      (await invoiceRow(invoice.invoiceId)).lines[0]?.returnedQty.toString(),
    ).toBe('1');
    expect(
      (await ledgerOf(customer)).filter(
        (entry) => entry.entryType === 'RETURN_CREDIT',
      ),
    ).toHaveLength(1);
  });

  it('republishes a return whose restock failed, with the same payload', async () => {
    const customer = await newCustomer('C-0010', 'Deir ez-Zor Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;

    const created = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'one came back damaged',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: line.lineId, quantity: '1', condition: 'RESTOCK' },
      ],
      idempotencyKey: 'return-retry',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const returnId = created.salesReturn.returnId;

    // inventory's answer: the restock was refused. The credit stays.
    await prisma.salesReturn.update({
      where: { id: returnId },
      data: { inventoryStatus: 'FAILED' },
    });

    const retried = await returns.retry({ actor: ACTOR, returnId });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.salesReturn).toMatchObject({
      returnId,
      status: 'CONFIRMED',
      inventoryStatus: 'PENDING',
      total: '12000',
      totalBase: '12000',
    });

    // Two events, one document: the retry publishes the confirmation again.
    const events = await eventsOf(returnId, SALES_RETURN_CONFIRMED_EVENT);
    expect(events).toHaveLength(2);
    expect(events[1]?.id).not.toBe(events[0]?.id);
    expect(events[1]?.payload).toEqual(events[0]?.payload);

    // The history records a republish, not a new stage of the return.
    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'SalesReturn', entityId: returnId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((row) => [row.fromStatus, row.toStatus])).toEqual([
      [null, 'CONFIRMED'],
      ['CONFIRMED', 'CONFIRMED'],
    ]);
    expect(history[1]?.reason).toContain('retry');

    // Retrying is about stock, never about the money.
    expect(
      (await ledgerOf(customer)).filter(
        (entry) => entry.entryType === 'RETURN_CREDIT',
      ),
    ).toHaveLength(1);
    expect(
      (await invoiceRow(invoice.invoiceId)).lines[0]?.returnedQty.toString(),
    ).toBe('1');

    // One retry at a time: the next one finds PENDING, not FAILED.
    expect(await returns.retry({ actor: ACTOR, returnId })).toEqual({
      ok: false,
      reason: 'not_failed',
    });
    expect(
      await returns.retry({
        actor: ACTOR,
        returnId: '0190f0aa-0000-7000-8000-000000000000',
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses to retry a return that restocks nothing', async () => {
    const customer = await newCustomer('C-0011', 'Idlib Market');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '2' },
    ]);
    const line = invoice.lines[0]!;

    const created = await returns.create({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      reason: 'all of it was scrapped',
      returnDate: '2026-03-05',
      lines: [
        { invoiceLineId: line.lineId, quantity: '1', condition: 'SCRAP' },
      ],
      idempotencyKey: 'return-scrap-retry',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.salesReturn.inventoryStatus).toBe('NOT_REQUIRED');

    // Even a stale FAILED answer cannot make a scrap-only return restock.
    await prisma.salesReturn.update({
      where: { id: created.salesReturn.returnId },
      data: { inventoryStatus: 'FAILED' },
    });

    expect(
      await returns.retry({
        actor: ACTOR,
        returnId: created.salesReturn.returnId,
      }),
    ).toEqual({ ok: false, reason: 'nothing_to_restock' });
    expect(
      await eventsOf(
        created.salesReturn.returnId,
        SALES_RETURN_CONFIRMED_EVENT,
      ),
    ).toHaveLength(1);
  });

  it('republishes a return nobody answered, oldest first and once per window', async () => {
    const customer = await newCustomer('C-0012', 'Raqqa Supplies');
    const invoice = await confirmedInvoice(customer, [
      { itemId: itemAId, quantity: '6' },
    ]);
    const line = invoice.lines[0]!;

    const createReturn = async (key: string, returnDate: string) => {
      const created = await returns.create({
        actor: ACTOR,
        invoiceId: invoice.invoiceId,
        reason: 'one came back',
        returnDate,
        lines: [
          { invoiceLineId: line.lineId, quantity: '1', condition: 'RESTOCK' },
        ],
        idempotencyKey: key,
      });
      if (!created.ok) {
        throw new Error(`create failed: ${created.reason}`);
      }
      return created.salesReturn;
    };

    const newer = await createReturn('monitor-newer', '2026-03-05');
    const older = await createReturn('monitor-older', '2026-03-06');
    // Two returns nobody answered: 40 and 20 minutes in PENDING, both past the
    // 15-minute window.
    for (const [returnId, minutes] of [
      [older.returnId, '40'],
      [newer.returnId, '20'],
    ] as const) {
      await prisma.$executeRawUnsafe(
        `UPDATE sales_returns
            SET confirmed_at = now() - ($2 || ' minutes')::interval,
                updated_at = now() - ($2 || ' minutes')::interval
          WHERE id = $1::uuid`,
        returnId,
        minutes,
      );
    }
    const fresh = await createReturn('monitor-fresh', '2026-03-07');

    // Oldest first; the limit leaves the second for the next run, and the
    // fresh return is not due at all.
    const first = await returns.monitor({ olderThanMinutes: 15, limit: 1 });
    expect(first.examined).toBe(1);
    expect(first.republished).toEqual([
      { returnId: older.returnId, returnNo: older.returnNo },
    ]);
    expect(
      Math.abs(Date.parse(first.cutoff) - (Date.now() - 15 * 60_000)),
    ).toBeLessThan(5_000);

    const second = await returns.monitor({ olderThanMinutes: 15, limit: 1 });
    expect(second.republished).toEqual([
      { returnId: newer.returnId, returnNo: newer.returnNo },
    ]);

    // The monitor's own history row is the throttle: nothing is due again, and
    // the fresh return is still waiting on its first answer.
    expect(await returns.monitor({ olderThanMinutes: 15, limit: 10 })).toMatchObject(
      { examined: 0, republished: [] },
    );
    expect(
      (await prisma.salesReturn.findUniqueOrThrow({ where: { id: fresh.returnId } }))
        .inventoryStatus,
    ).toBe('PENDING');

    // No duplication: two events, one document. The second carries exactly the
    // first's payload, so inventory's movement key finds the goods already
    // moved; the money and the returned quantity never moved twice.
    const events = await eventsOf(older.returnId, SALES_RETURN_CONFIRMED_EVENT);
    expect(events).toHaveLength(2);
    expect(events[1]?.id).not.toBe(events[0]?.id);
    expect(events[1]?.payload).toEqual(events[0]?.payload);

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'SalesReturn', entityId: older.returnId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((row) => [row.fromStatus, row.toStatus])).toEqual([
      [null, 'CONFIRMED'],
      ['CONFIRMED', 'CONFIRMED'],
    ]);
    expect(history[1]?.reason).toMatch(
      /^monitor: republished sales\.return\.confirmed\.v1 \(event /,
    );
    expect(history[1]?.actorId).toBeNull();

    const row = await prisma.salesReturn.findUniqueOrThrow({
      where: { id: older.returnId },
    });
    expect(row.inventoryStatus).toBe('PENDING');
    // Three returns, three credits: the monitor added none.
    expect(
      (await ledgerOf(customer)).filter(
        (entry) => entry.entryType === 'RETURN_CREDIT',
      ),
    ).toHaveLength(3);
    expect(
      (await invoiceRow(invoice.invoiceId)).lines[0]?.returnedQty.toString(),
    ).toBe('3');
  });
});
