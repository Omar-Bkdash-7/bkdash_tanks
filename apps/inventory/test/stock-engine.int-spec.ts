import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { decimalOf } from '@bkdash/money';
import { Decimal } from 'decimal.js';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import type { Prisma } from '../src/generated/prisma/client.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  StockEngine,
  type AppliedMovement,
  type StockMovementRequest,
} from '../src/stock/stock-engine.js';
import { InsufficientStockError, InvalidMovementError } from '../src/stock/stock-errors.js';

/** A valid uuid for `sourceId` (soft reference; nothing resolves it). */
const SOURCE_ID = '0190f0aa-0000-7000-8000-0000000000aa';
const BUSINESS_DATE = '2026-01-15';

/**
 * M2.3 verification (docs/tasks/m2.md): the movement engine on a real
 * PostgreSQL — weighted average, balance locking in ascending itemId order,
 * the per-item negative policy, idempotency through the unique key, reversals,
 * two concurrent movements that must not break the invariants, and a property
 * test over random movement sequences.
 */
describe('stock engine (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  const engine = new StockEngine();

  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  function runLoop(mode: 'migrate-deploy' | 'db-seed'): void {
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

  let skuCounter = 0;
  async function createItem(allowNegative: boolean): Promise<string> {
    skuCounter += 1;
    const item = await prisma.item.create({
      data: {
        sku: `ENGINE-${skuCounter}`,
        type: 'RAW_MATERIAL',
        name: `Engine item ${skuCounter}`,
        unitCode: 'KG',
        allowNegative,
      },
    });
    return item.id;
  }

  async function apply(
    requests: StockMovementRequest[],
  ): Promise<{ applied: AppliedMovement[]; skipped: string[] }> {
    return prisma.$transaction((tx: Prisma.TransactionClient) =>
      engine.apply(tx, requests),
    );
  }

  function inbound(
    itemId: string,
    quantity: string,
    unitCostBase: string,
    seq: number,
  ): StockMovementRequest {
    return {
      itemId,
      type: 'PURCHASE',
      quantity,
      unitCostBase,
      sourceType: 'PURCHASE_INVOICE',
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq,
      businessDate: BUSINESS_DATE,
    };
  }

  function outbound(
    itemId: string,
    quantity: string,
    seq: number,
  ): StockMovementRequest {
    return {
      itemId,
      type: 'SALE',
      quantity,
      sourceType: 'SALES_INVOICE',
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq,
      businessDate: BUSINESS_DATE,
    };
  }

  function balanceOf(itemId: string) {
    return prisma.stockBalance.findUniqueOrThrow({ where: { itemId } });
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    runLoop('migrate-deploy');
    runLoop('db-seed');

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

  it('sets the average from an opening movement and stores the row values', async () => {
    const itemId = await createItem(true);
    const result = await apply([inbound(itemId, '10', '5', 1)]);

    expect(result.applied).toHaveLength(1);
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('10');
    expect(balance.avgCostBase.toString()).toBe('5');
    expect(balance.valueBase.toString()).toBe('50');

    const movement = await prisma.stockMovement.findFirstOrThrow({
      where: { itemId },
    });
    expect(movement.quantity.toString()).toBe('10');
    expect(movement.valueBase.toString()).toBe('50');
    expect(movement.balanceAfter.toString()).toBe('10');
    expect(movement.avgCostAfter.toString()).toBe('5');
    expect(movement.idempotencyKey).toBe(
      `PURCHASE_INVOICE:${SOURCE_ID}:${itemId}:1`,
    );
  });

  it('blends a second inbound into the weighted average', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '10', '5', 1)]);
    await apply([inbound(itemId, '10', '7', 2)]);

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('20');
    expect(balance.avgCostBase.toString()).toBe('6');
    expect(balance.valueBase.toString()).toBe('120');
  });

  it('prices an outbound at the current average and leaves it unchanged', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '20', '6', 1)]);
    await apply([outbound(itemId, '-4', 1)]);

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('16');
    expect(balance.avgCostBase.toString()).toBe('6');
    expect(balance.valueBase.toString()).toBe('96');

    const last = await prisma.stockMovement.findFirstOrThrow({
      where: { itemId, type: 'SALE' },
    });
    expect(last.unitCostBase.toString()).toBe('6');
    expect(last.valueBase.toString()).toBe('-24');
  });

  it('refuses to make a non-negative item negative, and writes nothing', async () => {
    const itemId = await createItem(false);
    await apply([inbound(itemId, '5', '2', 1)]);

    await expect(
      apply([outbound(itemId, '-6', 1)]),
    ).rejects.toBeInstanceOf(InsufficientStockError);

    try {
      await apply([outbound(itemId, '-6', 1)]);
    } catch (error) {
      expect(error).toBeInstanceOf(InsufficientStockError);
      const reasons = (error as InsufficientStockError).reasons;
      expect(reasons).toEqual([
        { itemId, requested: '-6', available: '5' },
      ]);
    }

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('5');
    const movements = await prisma.stockMovement.count({ where: { itemId } });
    expect(movements).toBe(1);
  });

  it('allows a negative balance when the item permits it', async () => {
    const itemId = await createItem(true);
    await apply([outbound(itemId, '-5', 1)]);
    const negative = await balanceOf(itemId);
    expect(negative.onHand.toString()).toBe('-5');

    // An inbound over a negative balance takes its own cost as the average.
    await apply([inbound(itemId, '10', '3', 2)]);
    const recovered = await balanceOf(itemId);
    expect(recovered.onHand.toString()).toBe('5');
    expect(recovered.avgCostBase.toString()).toBe('3');
    expect(recovered.valueBase.toString()).toBe('15');
  });

  it('re-applying the same batch writes nothing (unique idempotency key)', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '7', '3', 1)]);
    const replayed = await apply([inbound(itemId, '7', '3', 1)]);

    expect(replayed.applied).toHaveLength(0);
    expect(replayed.skipped).toEqual([
      `PURCHASE_INVOICE:${SOURCE_ID}:${itemId}:1`,
    ]);
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('7');
  });

  it('reverses an inbound at its original cost and recomputes the average', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '10', '5', 1)]);
    await apply([inbound(itemId, '10', '7', 2)]);
    const first = await prisma.stockMovement.findFirstOrThrow({
      where: { itemId, idempotencyKey: `PURCHASE_INVOICE:${SOURCE_ID}:${itemId}:1` },
    });

    const result = await apply([
      {
        itemId,
        type: 'PURCHASE',
        sourceType: 'PURCHASE_INVOICE',
        sourceId: SOURCE_ID,
        sourceLineId: itemId,
        seq: 3,
        businessDate: BUSINESS_DATE,
        reversalOfId: first.id,
      },
    ]);

    expect(result.applied).toHaveLength(1);
    const reversal = result.applied[0];
    expect(reversal.quantity).toBe('-10');
    expect(reversal.unitCostBase).toBe('5');

    // (20 x 6 + -10 x 5) / 10 = 7
    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('10');
    expect(balance.avgCostBase.toString()).toBe('7');
    expect(balance.valueBase.toString()).toBe('70');
  });

  it('replays a redelivered cancellation as a no-op, not as a refusal', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '6', '4', 1)]);
    const original = await prisma.stockMovement.findFirstOrThrow({
      where: { itemId },
    });
    const reversal: StockMovementRequest = {
      itemId,
      type: 'PURCHASE',
      sourceType: 'PURCHASE_INVOICE',
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq: 2,
      businessDate: BUSINESS_DATE,
      reversalOfId: original.id,
    };

    const first = await apply([reversal]);
    expect(first.applied).toHaveLength(1);
    const afterFirst = await balanceOf(itemId);
    expect(afterFirst.onHand.toString()).toBe('0');

    // The broker redelivers the same cancellation: same key, so it is skipped
    // and the balance does not move again.
    const replay = await apply([reversal]);
    expect(replay.applied).toHaveLength(0);
    expect(replay.skipped).toEqual([
      `PURCHASE_INVOICE:${SOURCE_ID}:${itemId}:2:REV`,
    ]);
    const afterReplay = await balanceOf(itemId);
    expect(afterReplay.onHand.toString()).toBe('0');
    expect(afterReplay.version).toBe(afterFirst.version);
    const rows = await prisma.stockMovement.findMany({
      where: { itemId, reversalOfId: original.id },
    });
    expect(rows).toHaveLength(1);
  });

  it('refuses a DIFFERENT reversal of the same movement', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '4', '2', 1)]);
    const first = await prisma.stockMovement.findFirstOrThrow({
      where: { itemId },
    });
    const reversal = {
      itemId,
      type: 'PURCHASE' as const,
      sourceType: 'PURCHASE_INVOICE' as const,
      sourceId: SOURCE_ID,
      sourceLineId: itemId,
      seq: 2,
      businessDate: BUSINESS_DATE,
      reversalOfId: first.id,
    };
    await apply([reversal]);
    await expect(
      apply([{ ...reversal, seq: 3 }]),
    ).rejects.toBeInstanceOf(InvalidMovementError);
  });

  it('serialises two concurrent movements on one item without losing either', async () => {
    const itemId = await createItem(true);
    await apply([inbound(itemId, '10', '4', 1)]);

    await Promise.all([
      prisma.$transaction((tx: Prisma.TransactionClient) =>
        engine.apply(tx, [inbound(itemId, '5', '2', 2)]),
      ),
      prisma.$transaction((tx: Prisma.TransactionClient) =>
        engine.apply(tx, [outbound(itemId, '-3', 2)]),
      ),
    ]);

    const balance = await balanceOf(itemId);
    expect(balance.onHand.toString()).toBe('12');
    expect(balance.avgCostBase.gt(0)).toBe(true);
    expect(balance.valueBase.toString()).toBe(
      balance.onHand
        .mul(balance.avgCostBase)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toString(),
    );
    const movements = await prisma.stockMovement.count({ where: { itemId } });
    expect(movements).toBe(3);
  });

  it('keeps balance = sum of movements and value = balance x average over random sequences', async () => {
    const itemId = await createItem(true);

    // A deterministic PRNG (mulberry32) so a failure is reproducible.
    let seed = 0x9e3779b9;
    function random(): number {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    const total = 60;
    const quantities: string[] = [];
    // key -> the balance the engine reported right after that movement.
    const reported = new Map<string, string>();
    for (let seq = 1; seq <= total; seq += 1) {
      // Quantities in steps of 0.5 between -4 and 4, never zero.
      let steps = Math.round((random() * 16 - 8));
      if (steps === 0) steps = 1;
      const quantity = steps > 0 ? `${steps / 2}` : `-${-steps / 2}`;
      quantities.push(quantity);

      const result = quantity.startsWith('-')
        ? await apply([outbound(itemId, quantity, seq)])
        : await apply([
            inbound(itemId, quantity, ((1 + Math.round(random() * 800)) / 100).toFixed(2), seq),
          ]);
      expect(result.applied).toHaveLength(1);
      reported.set(result.applied[0].idempotencyKey, result.applied[0].balanceAfter);
    }

    const balance = await balanceOf(itemId);
    const sum = quantities.reduce(
      (acc, quantity) => acc.plus(decimalOf(quantity)),
      decimalOf('0'),
    );
    expect(balance.onHand.toString()).toBe(sum.toString());
    expect(balance.valueBase.toString()).toBe(
      balance.onHand
        .mul(balance.avgCostBase)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        .toString(),
    );

    // Every stored row kept the balanceAfter the engine reported, so no
    // movement was lost or applied twice on the way to the database.
    const movements = await prisma.stockMovement.findMany({ where: { itemId } });
    expect(movements).toHaveLength(total);
    for (const movement of movements) {
      expect(movement.balanceAfter.toString()).toBe(
        reported.get(movement.idempotencyKey),
      );
    }
  });
});
