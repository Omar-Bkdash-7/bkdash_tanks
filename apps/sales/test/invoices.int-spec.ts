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
import { InvoiceService } from '../src/invoices/invoice.service.js';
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
 * M4.6 verification of docs/tasks/m4.md: an invoice written directly (priced
 * from the price list) or from an order (copying its remaining lines and
 * snapshots), the WALK_IN per-sale snapshot, the credit-limit check measured
 * in both currencies at the invoice's rate with `sales:override-credit`,
 * `DRAFT → CONFIRMING` with an Idempotency-Key that never publishes twice,
 * INV numbering, `status_history`, and `invoicedQty` on the order.
 */
describe('sales invoices (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let invoices: InvoiceService;
  let orders: OrderService;
  let postgres: StartedPostgres;

  let walkInId: string;
  let creditCustomerId: string;
  let limitCustomerId: string;
  let otherCustomerId: string;
  let itemAId: string;
  let itemBId: string;

  const items = new Map<string, OrderItemOutcome>();

  const resolver: OrderItemsResolver = {
    resolve(itemId: string): Promise<OrderItemOutcome> {
      return Promise.resolve(
        items.get(itemId) ?? { ok: false, reason: 'not_found' },
      );
    },
  };

  const invoiceEvents = (invoiceId: string) =>
    prisma.outboxEvent.findMany({
      where: { aggregateId: invoiceId },
      orderBy: { occurredAt: 'asc' },
    });

  const history = (entityType: string, entityId: string) =>
    prisma.statusHistory.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: 'asc' },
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

    orders = new OrderService({
      prisma,
      outbox: new OutboxService(),
      items: resolver,
      timeZone: 'Asia/Damascus',
    });
    invoices = new InvoiceService({
      prisma,
      outbox: new OutboxService(),
      items: resolver,
      timeZone: 'Asia/Damascus',
    });

    itemAId = '0190f0aa-0000-7000-8000-0000000a0001';
    itemBId = '0190f0aa-0000-7000-8000-0000000b0002';
    items.set(itemAId, {
      ok: true,
      item: {
        itemId: itemAId,
        sku: 'A-100',
        name: 'Water 0.5L',
        unitCode: 'CARTON',
      },
    });
    items.set(itemBId, {
      ok: true,
      item: {
        itemId: itemBId,
        sku: 'B-200',
        name: 'Water 1.5L',
        unitCode: 'CARTON',
      },
    });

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
          itemId: itemAId,
          itemSku: 'A-100',
          itemName: 'Water 0.5L',
          currency: 'SYP',
          minQty: '10',
          unitPrice: '11000',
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
        {
          priceListId: retail.id,
          itemId: itemAId,
          itemSku: 'A-100',
          itemName: 'Water 0.5L',
          currency: 'USD',
          minQty: '1',
          unitPrice: '10.50',
        },
      ],
    });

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

    const credit = await prisma.customer.create({
      data: {
        code: 'C-0001',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Al Noor Trading',
        priceListId: retail.id,
        paymentTermsDays: 30,
      },
    });
    creditCustomerId = credit.id;

    const limited = await prisma.customer.create({
      data: {
        code: 'C-0002',
        type: 'WHOLESALE',
        status: 'ACTIVE',
        name: 'Damascus Stores',
        priceListId: retail.id,
        creditLimitBase: '2000000',
      },
    });
    limitCustomerId = limited.id;

    const other = await prisma.customer.create({
      data: {
        code: 'C-0003',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Homs Market',
        priceListId: retail.id,
      },
    });
    otherCustomerId = other.id;

    // The limited customer already owes us: 1,500,000 SYP plus 20 USD.
    await prisma.customerLedgerEntry.createMany({
      data: [
        {
          customerId: limitCustomerId,
          currency: 'SYP',
          amount: '1500000',
          fxRate: '1',
          baseAmount: '1500000',
          entryType: 'OPENING_BALANCE',
          sourceType: 'TEST',
          businessDate: new Date('2026-02-01T00:00:00Z'),
          idempotencyKey: 'TEST:LIMIT:SYP',
        },
        {
          customerId: limitCustomerId,
          currency: 'USD',
          amount: '20',
          fxRate: '15000',
          baseAmount: '300000',
          entryType: 'OPENING_BALANCE',
          sourceType: 'TEST',
          businessDate: new Date('2026-02-01T00:00:00Z'),
          idempotencyKey: 'TEST:LIMIT:USD',
        },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  const baseMessage = () => ({
    actor: ACTOR,
    invoiceDate: TODAY,
  });

  it('prices a direct invoice and types the WALK_IN customer per sale', async () => {
    const created = await invoices.create({
      ...baseMessage(),
      customerId: walkInId,
      customerName: 'Ahmad Ali',
      customerPhone: '+963944000000',
      currency: 'SYP',
      lines: [
        { itemId: itemAId, quantity: '12' }, // 11,000 tier → 132,000
        { itemId: itemBId, quantity: '2' }, // 5,000 → 10,000
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const invoice = created.invoice;
    expect(invoice).toMatchObject({
      invoiceNo: 'INV-2026-000001',
      status: 'DRAFT',
      paymentStatus: 'UNPAID',
      deliveryStatus: 'NOT_REQUIRED',
      customerName: 'Ahmad Ali',
      customerPhone: '+963944000000',
      currency: 'SYP',
      fxRate: '1',
      invoiceDate: TODAY,
      dueDate: null,
      deliveryMethod: 'PICKUP',
      total: '142000',
      totalBase: '142000',
      paidAmount: '0',
      version: 1,
    });
    expect(invoice.lines).toHaveLength(2);
    expect(invoice.lines[0]).toMatchObject({
      orderLineId: null,
      itemSku: 'A-100',
      quantity: '12',
      lineTotal: '132000',
    });

    expect(await history('Invoice', invoice.invoiceId)).toMatchObject([
      { fromStatus: null, toStatus: 'DRAFT', actorId: ACTOR.userId },
    ]);
    // A draft invoices nothing until it is confirmed.
    expect(await invoiceEvents(invoice.invoiceId)).toHaveLength(0);

    // A walk-in is cash at the counter: its zero limit does not need an
    // override to confirm.
    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      idempotencyKey: 'walkin-confirm-0001',
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.invoice.status).toBe('CONFIRMING');
    expect(confirmed.invoice.version).toBe(2);

    expect(
      (await history('Invoice', invoice.invoiceId)).map((row) => row.toStatus),
    ).toEqual(['DRAFT', 'CONFIRMING']);

    const published = await invoiceEvents(invoice.invoiceId);
    expect(published).toHaveLength(1);
    expect(published[0]?.type).toBe('sales.invoice.submitted.v1');
    expect(published[0]?.aggregateType).toBe('Invoice');
    const payload = published[0]?.payload as {
      invoiceId: string;
      orderId: string | null;
      customerId: string;
      currency: string;
      businessDate: string;
      idempotencyKey: string;
      lines: Array<{
        lineId: string;
        orderLineId: string | null;
        itemId: string;
        quantity: string;
      }>;
    };
    expect(payload).toMatchObject({
      invoiceId: invoice.invoiceId,
      orderId: null,
      customerId: walkInId,
      currency: 'SYP',
      businessDate: TODAY,
      idempotencyKey: `INVOICE:${invoice.invoiceId}`,
    });
    expect(payload.lines).toHaveLength(2);
    expect(payload.lines[0]).toEqual({
      lineId: confirmed.invoice.lines[0]?.lineId,
      orderLineId: null,
      itemId: itemAId,
      quantity: '12',
    });
  });

  it('invoices an order and moves its invoicedQty and status', async () => {
    const draft = await orders.create({
      actor: ACTOR,
      source: 'STAFF',
      customerId: creditCustomerId,
      currency: 'SYP',
      orderDate: TODAY,
      deliveryMethod: 'PICKUP',
      lines: [
        { itemId: itemAId, quantity: '10' }, // 11,000 → 110,000
        { itemId: itemBId, quantity: '1' }, // 5,000
      ],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const confirmedOrder = await orders.confirm({
      actor: ACTOR,
      orderId: draft.order.orderId,
    });
    expect(confirmedOrder.ok).toBe(true);
    if (!confirmedOrder.ok) return;

    const created = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const invoice = created.invoice;

    expect(invoice.orderId).toBe(draft.order.orderId);
    expect(invoice.customerId).toBe(creditCustomerId);
    expect(invoice.currency).toBe('SYP');
    expect(invoice.deliveryMethod).toBe('PICKUP');
    expect(invoice.total).toBe('115000');
    // The customer's 30-day terms set the due date.
    expect(invoice.dueDate).toBe('2026-04-01');
    expect(invoice.lines.map((line) => line.quantity)).toEqual(['10', '1']);
    expect(invoice.lines[0]?.orderLineId).toBe(
      draft.order.lines[0]?.lineId,
    );

    // A draft changes nothing on the order.
    let order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
      include: { lines: true },
    });
    expect(order.status).toBe('CONFIRMED');
    expect(order.lines.map((line) => line.invoicedQty.toString())).toEqual([
      '0',
      '0',
    ]);

    const confirmed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      idempotencyKey: 'order-invoice-confirm-1',
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.invoice.lines[0]?.orderLineId).toBe(
      draft.order.lines[0]?.lineId,
    );

    order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
      include: { lines: { orderBy: { lineNo: 'asc' } } },
    });
    expect(order.status).toBe('INVOICED');
    expect(order.lines.map((line) => line.invoicedQty.toString())).toEqual([
      '10',
      '1',
    ]);

    expect(
      (await history('SalesOrder', draft.order.orderId)).map(
        (row) => row.toStatus,
      ),
    ).toEqual(['DRAFT', 'CONFIRMED', 'INVOICED']);

    // Nothing is left to invoice.
    const again = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    expect(again).toEqual({ ok: false, reason: 'nothing_to_invoice' });
  });

  it('refuses a second invoice for lines another one already took', async () => {
    const draft = await orders.create({
      actor: ACTOR,
      source: 'STAFF',
      customerId: creditCustomerId,
      currency: 'SYP',
      orderDate: TODAY,
      deliveryMethod: 'PICKUP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    await orders.confirm({ actor: ACTOR, orderId: draft.order.orderId });

    // Two drafts from the same order: both see the full quantity left.
    const first = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    const second = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const won = await invoices.confirm({
      actor: ACTOR,
      invoiceId: first.invoice.invoiceId,
      idempotencyKey: 'race-invoice-first',
    });
    expect(won.ok).toBe(true);

    const lost = await invoices.confirm({
      actor: ACTOR,
      invoiceId: second.invoice.invoiceId,
      idempotencyKey: 'race-invoice-second',
    });
    expect(lost).toEqual({ ok: false, reason: 'over_invoiced' });
    const untouched = await prisma.invoice.findUniqueOrThrow({
      where: { id: second.invoice.invoiceId },
    });
    expect(untouched.status).toBe('DRAFT');
    expect(await invoiceEvents(second.invoice.invoiceId)).toHaveLength(0);
  });

  it('measures the credit limit in both currencies at the invoice rate', async () => {
    // 1,500,000 SYP + 20 USD × 15,000 = 1,800,000 SYP of exposure.
    // The invoice adds 21.00 USD × 15,000 = 315,000 → over the 2,000,000 limit.
    const created = await invoices.create({
      ...baseMessage(),
      customerId: limitCustomerId,
      currency: 'USD',
      fxRate: '15000',
      lines: [{ itemId: itemAId, quantity: '2' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const invoice = created.invoice;
    expect(invoice.total).toBe('21');
    expect(invoice.totalBase).toBe('315000');

    const refused = await invoices.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      idempotencyKey: 'credit-refused-0001',
    });
    expect(refused).toEqual({
      ok: false,
      reason: 'credit_limit_exceeded',
      exposureBase: '1800000.00',
      creditLimitBase: '2000000.00',
      invoiceBase: '315000.00',
    });
    const stillDraft = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.invoiceId },
    });
    expect(stillDraft.status).toBe('DRAFT');
    expect(await invoiceEvents(invoice.invoiceId)).toHaveLength(0);

    // The boundary is inclusive: 1,800,000 + 200,000 = the 2,000,000 limit.
    const boundary = await invoices.create({
      ...baseMessage(),
      customerId: limitCustomerId,
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '40' }], // 5,000 × 40
    });
    expect(boundary.ok).toBe(true);
    if (!boundary.ok) return;
    expect(boundary.invoice.totalBase).toBe('200000');

    const atLimit = await invoices.confirm({
      actor: ACTOR,
      invoiceId: boundary.invoice.invoiceId,
      idempotencyKey: 'credit-boundary-01',
    });
    expect(atLimit.ok).toBe(true);

    // That boundary invoice is CONFIRMING: its ledger row arrives with the
    // saga's reply, but the debt already exists, so it counts. Without it the
    // 21.00 USD invoice would still fit and the limit could be spent twice.
    const pendingCounted = await invoices.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      idempotencyKey: 'credit-refused-0002',
    });
    expect(pendingCounted).toEqual({
      ok: false,
      reason: 'credit_limit_exceeded',
      exposureBase: '2000000.00',
      creditLimitBase: '2000000.00',
      invoiceBase: '315000.00',
    });

    const allowed = await invoices.confirm({
      actor: ACTOR,
      invoiceId: invoice.invoiceId,
      idempotencyKey: 'credit-override-01',
      overrideCredit: true,
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.invoice.status).toBe('CONFIRMING');
  });

  it('starts a delivery invoice as PENDING and a pickup one as NOT_REQUIRED', async () => {
    const draft = await orders.create({
      actor: ACTOR,
      source: 'STAFF',
      customerId: otherCustomerId,
      currency: 'SYP',
      orderDate: TODAY,
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Mezzeh, Damascus',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    await orders.confirm({ actor: ACTOR, orderId: draft.order.orderId });

    // Delivery is an attribute of the order and a state of the invoice:
    // `sales_orders` has no `delivery_status` column (08-sales.md), so an
    // order never claims to be delivered — its invoice does.
    const order = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
    });
    expect(order.deliveryMethod).toBe('DELIVERY');
    expect(order.deliveryAddress).toBe('Mezzeh, Damascus');
    expect('deliveryStatus' in order).toBe(false);

    const created = await invoices.create({
      ...baseMessage(),
      orderId: draft.order.orderId,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.invoice).toMatchObject({
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Mezzeh, Damascus',
      deliveryStatus: 'PENDING',
      deliveredAt: null,
    });
    // Read the row back: the column default must not overwrite what creation
    // decided for an invoice written from a delivery order.
    const stored = await prisma.invoice.findUniqueOrThrow({
      where: { id: created.invoice.invoiceId },
    });
    expect(stored.deliveryMethod).toBe('DELIVERY');
    expect(stored.deliveryStatus).toBe('PENDING');
    expect(stored.deliveredAt).toBeNull();

    const pickup = await invoices.create({
      ...baseMessage(),
      customerId: otherCustomerId,
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(pickup.ok).toBe(true);
    if (!pickup.ok) return;
    expect(pickup.invoice.deliveryStatus).toBe('NOT_REQUIRED');
    expect(
      (
        await prisma.invoice.findUniqueOrThrow({
          where: { id: pickup.invoice.invoiceId },
        })
      ).deliveryStatus,
    ).toBe('NOT_REQUIRED');
  });

  it('replays a confirmation with the same key without a second event', async () => {
    const created = await invoices.create({
      ...baseMessage(),
      customerId: otherCustomerId,
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const invoiceId = created.invoice.invoiceId;

    const first = await invoices.confirm({
      actor: ACTOR,
      invoiceId,
      idempotencyKey: 'same-key-confirm-01',
    });
    expect(first.ok).toBe(true);

    const replay = await invoices.confirm({
      actor: ACTOR,
      invoiceId,
      idempotencyKey: 'same-key-confirm-01',
    });
    expect(replay).toEqual(first);
    expect(await invoiceEvents(invoiceId)).toHaveLength(1);

    // A different key on a confirmed invoice is a refused transition, not a
    // second submission.
    const otherKey = await invoices.confirm({
      actor: ACTOR,
      invoiceId,
      idempotencyKey: 'different-key-0001',
    });
    expect(otherKey).toEqual({ ok: false, reason: 'not_draft' });
    expect(await invoiceEvents(invoiceId)).toHaveLength(1);

    // Reusing a key for another invoice is a conflict, not a replay.
    const second = await invoices.create({
      ...baseMessage(),
      customerId: otherCustomerId,
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const conflict = await invoices.confirm({
      actor: ACTOR,
      invoiceId: second.invoice.invoiceId,
      idempotencyKey: 'same-key-confirm-01',
    });
    expect(conflict).toEqual({ ok: false, reason: 'key_conflict' });
  });

  it('scopes a read to the customer and lists only their invoices', async () => {
    const created = await invoices.create({
      ...baseMessage(),
      customerId: otherCustomerId,
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const invoiceId = created.invoice.invoiceId;

    expect(
      await invoices.get({ invoiceId, customerId: creditCustomerId }),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(await invoices.get({ invoiceId, customerId: otherCustomerId })).toMatchObject({
      ok: true,
      invoice: { invoiceId },
    });

    const listed = await invoices.list({
      customerId: otherCustomerId,
      limit: 50,
      offset: 0,
    });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.invoices.every((row) => row.customerId === otherCustomerId)).toBe(
      true,
    );
    expect(
      listed.invoices.some((row) => row.invoiceId === invoiceId),
    ).toBe(true);

    expect(
      listed.invoices.some((row) => row.customerId === creditCustomerId),
    ).toBe(false);
  });
});
