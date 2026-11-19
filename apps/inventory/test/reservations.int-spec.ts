import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import type { Prisma } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  ReservationsService,
  reservationKeyOf,
} from '../src/stock/reservations.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
/**
 * Fresh order/line ids per test: the suite shares one database, and reusing a
 * cancelled order's id would hit its old keys instead of a clean hold.
 */
let idCounter = 0;
function nextIds() {
  idCounter += 1;
  const head = `0190f0aa-0000-7000-8000-`;
  const tail = idCounter.toString(16).padStart(11, '0');
  return {
    orderA: `${head}c${tail}`,
    orderB: `${head}e${tail}`,
    lineA: `${head}d${tail}`,
    lineB: `${head}f${tail}`,
  };
}

/**
 * M4.5 verification (docs/tasks/m4.md): holds on `available = on_hand -
 * reserved`, the last-unit race between two confirmed orders, the release on
 * cancellation restoring availability, per-line idempotency and the
 * all-or-nothing rule for a multi-line order.
 */
describe('stock reservations (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  const reservations = new ReservationsService();

  function runLoop(mode: 'migrate-deploy'): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', mode, 'inventory'],
      {
        cwd: repoRoot,
        env: { ...process.env, INVENTORY_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop ${mode} failed:\n${result.stdout}\n${result.stderr}`,
      );
    }
  }

  let counter = 0;
  async function createItem(): Promise<string> {
    counter += 1;
    await prisma.unit.upsert({
      where: { code: 'CARTON' },
      update: {},
      create: { code: 'CARTON', name: 'Carton', kind: 'COUNT' },
    });
    const item = await prisma.item.create({
      data: {
        sku: `RES-${counter}`,
        type: 'TRADED_GOOD',
        name: `Reserved item ${counter}`,
        unitCode: 'CARTON',
        allowNegative: false,
      },
    });
    return item.id;
  }

  async function stockItem(itemId: string, quantity: string): Promise<void> {
    await prisma.stockBalance.create({
      data: { itemId, onHand: quantity, avgCostBase: '5', valueBase: '0' },
    });
  }

  function balanceOf(itemId: string) {
    return prisma.stockBalance.findUniqueOrThrow({ where: { itemId } });
  }

  function reservationOf(orderId: string) {
    return prisma.stockReservation.findFirstOrThrow({
      where: { sourceId: orderId },
    });
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    runLoop('migrate-deploy');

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

  it('raises reserved, leaves onHand alone and stores the key', async () => {
    const { orderA, lineA } = nextIds();
    const itemId = await createItem();
    await stockItem(itemId, '10');

    const result = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, [
        { lineId: lineA, itemId, quantity: '4' },
      ]),
    );

    expect(result.shortages).toEqual([]);
    expect(result.applied).toEqual([{ lineId: lineA, quantity: '4' }]);
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('10');
    expect(balance.reserved.toString()).toBe('4');

    const row = await reservationOf(orderA);
    expect(row.status).toBe('ACTIVE');
    expect(row.quantity.toString()).toBe('4');
    expect(row.sourceType).toBe('SALES_ORDER');
    expect(row.sourceLineId).toBe(lineA);
    expect(row.idempotencyKey).toBe(reservationKeyOf(orderA, lineA));
  });

  it('replays the same order without holding twice', async () => {
    const { orderA, lineA } = nextIds();
    const itemId = await createItem();
    await stockItem(itemId, '5');
    const lines = [{ lineId: lineA, itemId, quantity: '2' }];

    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, lines),
    );
    const replay = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, lines),
    );

    expect(replay.applied).toEqual([]);
    const balance = await balanceOf(itemId);
    expect(balance.reserved.toString()).toBe('2');
    expect(
      await prisma.stockReservation.count({ where: { sourceId: orderA } }),
    ).toBe(1);
  });

  it('refuses the whole order when one line is short', async () => {
    const { orderA, lineA, lineB } = nextIds();
    const plenty = await createItem();
    const scarce = await createItem();
    await stockItem(plenty, '100');
    await stockItem(scarce, '1');

    const result = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, [
        { lineId: lineA, itemId: plenty, quantity: '5' },
        { lineId: lineB, itemId: scarce, quantity: '3' },
      ]),
    );

    // The reason names the item, what was asked and what was available.
    expect(result.applied).toEqual([]);
    expect(result.shortages).toEqual([
      { itemId: scarce, requested: '3', available: '1' },
    ]);
    expect((await balanceOf(plenty)).reserved.toString()).toBe('0');
    expect((await balanceOf(scarce)).reserved.toString()).toBe('0');
    expect(
      await prisma.stockReservation.count({ where: { sourceId: orderA } }),
    ).toBe(0);
  });

  it('lets exactly one of two orders have the last unit', async () => {
    const { orderA, orderB, lineA, lineB } = nextIds();
    const itemId = await createItem();
    await stockItem(itemId, '1');

    const results = await Promise.all([
      prisma.$transaction((tx: Prisma.TransactionClient) =>
        reservations.reserve(tx, orderA, [
          { lineId: lineA, itemId, quantity: '1' },
        ]),
      ),
      prisma.$transaction((tx: Prisma.TransactionClient) =>
        reservations.reserve(tx, orderB, [
          { lineId: lineB, itemId, quantity: '1' },
        ]),
      ),
    ]);

    const winners = results.filter((result) => result.applied.length === 1);
    const losers = results.filter((result) => result.shortages.length === 1);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    // The loser knows exactly what it was missing.
    expect(losers[0].shortages).toEqual([
      { itemId, requested: '1', available: '0' },
    ]);

    const balance = await balanceOf(itemId);
    expect(balance.reserved.toString()).toBe('1');
    expect(
      await prisma.stockReservation.count({
        where: { itemId, status: 'ACTIVE' },
      }),
    ).toBe(1);
  });

  it('releases the remaining hold on cancellation, restoring availability once', async () => {
    const { orderA, lineA } = nextIds();
    const itemId = await createItem();
    await stockItem(itemId, '3');
    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, [
        { lineId: lineA, itemId, quantity: '3' },
      ]),
    );

    // An invoice already consumed one unit of the hold (M4.6 consumption:
    // the quantity leaves both the balance's `reserved` and the hold).
    await prisma.stockReservation.updateMany({
      where: { sourceId: orderA },
      data: { consumedQty: '1' },
    });
    await prisma.stockBalance.update({
      where: { itemId },
      data: { reserved: { decrement: '1' } },
    });

    const released = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.release(tx, orderA),
    );

    expect(released).toEqual([{ lineId: lineA, quantity: '2' }]);
    const balance = await balanceOf(itemId);
    expect(balance.reserved.toString()).toBe('0');
    const row = await reservationOf(orderA);
    expect(row.status).toBe('COMPLETED');
    expect(row.releasedQty.toString()).toBe('3');
    expect(row.completedAt).not.toBeNull();

    // A redelivered cancellation finds no ACTIVE row: availability does not
    // move twice.
    const replay = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.release(tx, orderA),
    );
    expect(replay).toEqual([]);
    expect((await balanceOf(itemId)).reserved.toString()).toBe('0');
  });

  it('can reserve again after a cancelled order released its hold', async () => {
    const { orderA, orderB, lineA, lineB } = nextIds();
    const itemId = await createItem();
    await stockItem(itemId, '2');
    const lines = [{ lineId: lineA, itemId, quantity: '2' }];

    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderA, lines),
    );
    expect(
      (
        await prisma.$transaction((tx: Prisma.TransactionClient) =>
          reservations.reserve(tx, orderB, [
            { lineId: lineB, itemId, quantity: '2' },
          ]),
        )
      ).shortages,
    ).toEqual([{ itemId, requested: '2', available: '0' }]);

    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.release(tx, orderA),
    );

    const after = await prisma.$transaction((tx: Prisma.TransactionClient) =>
      reservations.reserve(tx, orderB, [
        { lineId: lineB, itemId, quantity: '2' },
      ]),
    );
    expect(after.applied).toEqual([{ lineId: lineB, quantity: '2' }]);
    expect((await balanceOf(itemId)).reserved.toString()).toBe('2');
  });
});
