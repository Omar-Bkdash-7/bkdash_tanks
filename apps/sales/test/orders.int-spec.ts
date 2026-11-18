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
 * M4.4 verification of docs/tasks/m4.md: orders priced from the price list
 * (or a manual price), delivery and totals through `libs/money`, the
 * DRAFT/REQUESTED/CONFIRMED/CANCELLED/REJECTED lifecycle with `status_history`
 * rows and the requested/confirmed/cancelled events, SO numbering, and a
 * customer-scoped read that never returns another customer's order.
 */
describe('sales orders (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orders: OrderService;
  let postgres: StartedPostgres;
  let customerId: string;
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

    const retail = await prisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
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
    items.set('0190f0aa-0000-7000-8000-0000000a0002', {
      ok: false,
      reason: 'archived',
    });

    await prisma.priceListItem.createMany({
      data: [
        {
          priceListId: retail.id,
          itemId: itemAId,
          itemSku: 'A-100',
          itemName: 'Water 0.5L',
          currency: 'USD',
          minQty: '1',
          unitPrice: '10.50',
        },
        {
          priceListId: retail.id,
          itemId: itemAId,
          itemSku: 'A-100',
          itemName: 'Water 0.5L',
          currency: 'USD',
          minQty: '10',
          unitPrice: '9.00',
        },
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
          currency: 'USD',
          minQty: '1',
          unitPrice: '5.00',
        },
      ],
    });

    const first = await prisma.customer.create({
      data: {
        code: 'C-0001',
        type: 'RETAIL',
        name: 'Al Noor Trading',
        status: 'ACTIVE',
      },
    });
    customerId = first.id;
    const second = await prisma.customer.create({
      data: {
        code: 'C-0002',
        type: 'WHOLESALE',
        name: 'Damascus Stores',
        status: 'ACTIVE',
      },
    });
    otherCustomerId = second.id;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  const baseMessage = () => ({
    actor: ACTOR,
    source: 'STAFF' as const,
    customerId,
    currency: 'USD',
    fxRate: '15000',
    orderDate: TODAY,
    deliveryMethod: 'PICKUP' as const,
  });

  const events = (aggregateId: string) =>
    prisma.outboxEvent.findMany({
      where: { aggregateId },
      orderBy: { occurredAt: 'asc' },
    });

  it('prices the lines from the price list and totals them with delivery, discount and tax', async () => {
    const created = await orders.create({
      ...baseMessage(),
      deliveryFee: '5',
      discountAmount: '3',
      taxAmount: '1.25',
      lines: [
        { itemId: itemAId, quantity: '12' }, // 9.00 tier → 108.00
        { itemId: itemBId, quantity: '2' }, // 5.00 → 10.00
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const order = created.order;
    expect(order).toMatchObject({
      orderNo: 'SO-2026-000001',
      status: 'DRAFT',
      source: 'STAFF',
      reservationStatus: 'NOT_REQUIRED',
      orderDate: TODAY,
      currency: 'USD',
    });
    expect(order.lines).toHaveLength(2);
    expect(order.lines[0]).toMatchObject({
      lineNo: 1,
      itemSku: 'A-100',
      itemName: 'Water 0.5L',
      unitCode: 'CARTON',
      quantity: '12',
    });
    expect(Number(order.lines[0]?.unitPrice)).toBe(9);
    expect(Number(order.lines[0]?.lineTotal)).toBe(108);
    expect(Number(order.subtotal)).toBe(118);
    expect(Number(order.total)).toBe(121.25);
    // 121.25 USD × 15,000 = 1,818,750 SYP.
    expect(Number(order.totalBase)).toBe(1_818_750);

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'SalesOrder', entityId: order.orderId },
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromStatus: null,
      toStatus: 'DRAFT',
      actorId: ACTOR.userId,
    });
    // A staff draft is not a request: nothing is published yet.
    expect(await events(order.orderId)).toHaveLength(0);
  });

  it('defaults the order date to the factory calendar day, not the UTC day', async () => {
    const earlyMorning = new OrderService({
      prisma,
      outbox: new OutboxService(),
      items: resolver,
      timeZone: 'Asia/Damascus',
      // 00:30 on 2026-03-02 in Damascus is still 2026-03-01 in UTC: taking
      // the UTC day would file the order under yesterday.
      now: () => new Date('2026-03-01T21:30:00Z'),
    });
    const created = await earlyMorning.create({
      ...baseMessage(),
      orderDate: undefined,
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.order.orderDate).toBe('2026-03-02');
    // The number follows the same calendar day's year.
    expect(created.order.orderNo.startsWith('SO-2026-')).toBe(true);
  });

  it('accepts a manual line price (the gateway checked sales:override-price)', async () => {
    const created = await orders.create({
      ...baseMessage(),
      source: 'CUSTOMER_APP',
      lines: [{ itemId: itemAId, quantity: '1', unitPrice: '8.00' }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.order.orderNo).toMatch(/^SO-2026-\d{6}$/);
    expect(Number(created.order.lines[0]?.unitPrice)).toBe(8);
    expect(Number(created.order.total)).toBe(8);
  });

  it('refuses what it cannot price, and unknown or inactive parties', async () => {
    const noPrice = await orders.create({
      ...baseMessage(),
      currency: 'SYP',
      lines: [{ itemId: itemBId, quantity: '1' }], // only priced in USD
    });
    expect(noPrice).toEqual({ ok: false, reason: 'no_price' });

    const unknownItem = await orders.create({
      ...baseMessage(),
      lines: [
        { itemId: '0190f0aa-0000-7000-8000-0000000000ff', quantity: '1' },
      ],
    });
    expect(unknownItem).toEqual({ ok: false, reason: 'unknown_item' });

    const archived = await orders.create({
      ...baseMessage(),
      lines: [
        { itemId: '0190f0aa-0000-7000-8000-0000000a0002', quantity: '1' },
      ],
    });
    expect(archived).toEqual({ ok: false, reason: 'archived_item' });

    const euro = await orders.create({
      ...baseMessage(),
      currency: 'EUR',
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(euro).toEqual({ ok: false, reason: 'unsupported_currency' });

    const noRate = await orders.create({
      ...baseMessage(),
      fxRate: undefined,
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(noRate).toEqual({ ok: false, reason: 'missing_fx_rate' });

    const unknownCustomer = await orders.create({
      ...baseMessage(),
      customerId: '0190f0aa-0000-7000-8000-0000000000aa',
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(unknownCustomer).toEqual({ ok: false, reason: 'unknown_customer' });

    await prisma.customer.update({
      where: { id: customerId },
      data: { status: 'BLOCKED' },
    });
    const blocked = await orders.create({
      ...baseMessage(),
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(blocked).toEqual({ ok: false, reason: 'customer_inactive' });
    await prisma.customer.update({
      where: { id: customerId },
      data: { status: 'ACTIVE' },
    });

    const negative = await orders.create({
      ...baseMessage(),
      discountAmount: '20',
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(negative).toEqual({ ok: false, reason: 'invalid_line' });

    // Nothing of the refused attempts reached the table.
    expect(
      await prisma.salesOrder.count({ where: { customerId: otherCustomerId } }),
    ).toBe(0);
  });

  it('confirms a draft, publishes sales.order.confirmed and records the transition', async () => {
    const draft = await orders.create({
      ...baseMessage(),
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;

    const confirmed = await orders.confirm({
      actor: ACTOR,
      orderId: draft.order.orderId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.order.status).toBe('CONFIRMED');
    expect(confirmed.order.version).toBe(2);

    const row = await prisma.salesOrder.findUniqueOrThrow({
      where: { id: draft.order.orderId },
    });
    expect(row.confirmedAt).not.toBeNull();
    expect(row.confirmedBy).toBe(ACTOR.userId);

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'SalesOrder', entityId: draft.order.orderId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((entry) => entry.toStatus)).toEqual([
      'DRAFT',
      'CONFIRMED',
    ]);

    const published = await events(draft.order.orderId);
    expect(published).toHaveLength(1);
    expect(published[0]?.type).toBe('sales.order.confirmed.v1');
    expect(published[0]?.aggregateType).toBe('SalesOrder');
    expect(published[0]?.payload).toMatchObject({
      orderId: draft.order.orderId,
      customerId,
      lines: [
        {
          lineId: confirmed.order.lines[0]?.lineId,
          itemId: itemAId,
          quantity: '1',
        },
      ],
    });

    expect(
      await orders.confirm({ actor: ACTOR, orderId: draft.order.orderId }),
    ).toEqual({ ok: false, reason: 'not_confirmable' });
  });

  it('cancels a confirmed order with an event, and a draft without one', async () => {
    const draft = await orders.create({
      ...baseMessage(),
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;

    const cancelledDraft = await orders.cancel({
      actor: ACTOR,
      orderId: draft.order.orderId,
      reason: 'customer changed their mind',
    });
    expect(cancelledDraft.ok).toBe(true);
    if (!cancelledDraft.ok) return;
    expect(cancelledDraft.order.status).toBe('CANCELLED');
    // A draft never held stock, so there is nothing to release.
    expect(await events(draft.order.orderId)).toHaveLength(0);

    expect(
      await orders.cancel({ actor: ACTOR, orderId: draft.order.orderId }),
    ).toEqual({ ok: false, reason: 'not_cancellable' });

    const confirmedDraft = await orders.create({
      ...baseMessage(),
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(confirmedDraft.ok).toBe(true);
    if (!confirmedDraft.ok) return;
    await orders.confirm({ actor: ACTOR, orderId: confirmedDraft.order.orderId });

    const cancelled = await orders.cancel({
      actor: ACTOR,
      orderId: confirmedDraft.order.orderId,
      reason: 'out of stock',
    });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.order.status).toBe('CANCELLED');

    const published = await events(confirmedDraft.order.orderId);
    expect(published.map((event) => event.type)).toEqual([
      'sales.order.confirmed.v1',
      'sales.order.cancelled.v1',
    ]);
    expect(published[1]?.payload).toMatchObject({
      orderId: confirmedDraft.order.orderId,
      reason: 'out of stock',
    });
  });

  it('starts a customer-app order as REQUESTED, publishes it and lets staff reject or confirm', async () => {
    const requested = await orders.create({
      ...baseMessage(),
      source: 'CUSTOMER_APP',
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Mazzeh, Damascus',
      deliveryContactName: 'Sami',
      deliveryContactPhone: '+963944000111',
      customerNote: 'before noon please',
      lines: [{ itemId: itemAId, quantity: '2' }],
    });
    expect(requested.ok).toBe(true);
    if (!requested.ok) return;
    expect(requested.order).toMatchObject({
      status: 'REQUESTED',
      source: 'CUSTOMER_APP',
      deliveryMethod: 'DELIVERY',
      deliveryAddress: 'Mazzeh, Damascus',
      customerNote: 'before noon please',
    });

    const published = await events(requested.order.orderId);
    expect(published).toHaveLength(1);
    expect(published[0]?.type).toBe('sales.order.requested.v1');
    expect(published[0]?.payload).toMatchObject({
      orderId: requested.order.orderId,
      orderNo: requested.order.orderNo,
      customerName: 'Al Noor Trading',
      currency: 'USD',
    });

    // Rejection is the other way out of REQUESTED.
    const second = await orders.create({
      ...baseMessage(),
      source: 'CUSTOMER_APP',
      lines: [{ itemId: itemBId, quantity: '1' }],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const rejected = await orders.reject({
      actor: ACTOR,
      orderId: second.order.orderId,
      reason: 'minimum order not met',
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.order).toMatchObject({
      status: 'REJECTED',
      rejectReason: 'minimum order not met',
    });
    expect(
      await orders.confirm({ actor: ACTOR, orderId: second.order.orderId }),
    ).toEqual({ ok: false, reason: 'not_confirmable' });
    expect(
      await orders.reject({ actor: ACTOR, orderId: second.order.orderId, reason: 'again' }),
    ).toEqual({ ok: false, reason: 'not_rejectable' });

    // And confirmation is the forward path.
    const confirmed = await orders.confirm({
      actor: ACTOR,
      orderId: requested.order.orderId,
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.order.status).toBe('CONFIRMED');
  });

  it('numbers documents per year and scopes reads to one customer', async () => {
    const nextYear = await orders.create({
      ...baseMessage(),
      orderDate: '2027-01-05',
      customerId: otherCustomerId,
      lines: [{ itemId: itemAId, quantity: '1' }],
    });
    expect(nextYear.ok).toBe(true);
    if (!nextYear.ok) return;
    expect(nextYear.order.orderNo).toBe('SO-2027-000001');

    const mine = await orders.list({ customerId, limit: 200, offset: 0 });
    expect(mine.ok).toBe(true);
    expect(mine.orders.every((order) => order.customerId === customerId)).toBe(
      true,
    );
    expect(mine.total).toBe(
      await prisma.salesOrder.count({ where: { customerId } }),
    );

    const theirs = await orders.list({
      customerId: otherCustomerId,
      limit: 200,
      offset: 0,
    });
    expect(theirs.orders.map((order) => order.orderNo)).toEqual([
      'SO-2027-000001',
    ]);

    // A scoped read never sees another customer's document.
    const foreign = await orders.get({
      orderId: nextYear.order.orderId,
      customerId,
    });
    expect(foreign).toEqual({ ok: false, reason: 'not_found' });
    const own = await orders.get({
      orderId: nextYear.order.orderId,
      customerId: otherCustomerId,
    });
    expect(own.ok).toBe(true);

    const filtered = await orders.list({
      status: 'REJECTED',
      limit: 200,
      offset: 0,
    });
    expect(filtered.orders.every((order) => order.status === 'REJECTED')).toBe(
      true,
    );
  });
});
