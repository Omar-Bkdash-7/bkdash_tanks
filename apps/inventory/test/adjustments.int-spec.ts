import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';
import { ZodError } from 'zod';

// Relative imports on purpose: the test exercises the inventory service's OWN
// adjustment document (the M1.1 pattern of record).
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { AdjustmentsRpcHandlers } from '../src/rpc/adjustment-rpc.handlers.js';
import { AdjustmentsService } from '../src/stock/adjustments.service.js';
import type { AdjustmentSnapshot } from '@bkdash/contracts';

/** A valid actor id (the audit columns are uuids; nothing authenticates it). */
const ACTOR = { userId: '0190f0aa-0000-7000-8000-000000000001' };
const BUSINESS_DATE = '2026-03-01';

/**
 * M2.4 verification (docs/tasks/m2.md): the stock adjustment document of
 * docs/design/05-inventory.md and 13-flows.md flow 5 — an OPENING document
 * that sets the weighted average, a STOCKTAKE that lowers one item and raises
 * another with the balances moving exactly by the differences, a confirm that
 * is idempotent (twice generates the movements once), a cancel that reverses
 * a confirmed document exactly once, the `ADJ-YYYY-NNNNNN` numbering with its
 * per-year reset, the `status_history` rows, and the refusals (a strict item
 * that cannot go negative stays DRAFT; the per-type line rules throw).
 */
describe('stock adjustments (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let adjustments: AdjustmentsRpcHandlers;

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
  async function createItem(
    type: 'RAW_MATERIAL' | 'TRADED_GOOD',
  ): Promise<string> {
    skuCounter += 1;
    const item = await prisma.item.create({
      data: {
        sku: `ADJ-${skuCounter}`,
        type,
        name: `Adjustment item ${skuCounter}`,
        unitCode: 'PCS',
        allowNegative: type === 'RAW_MATERIAL',
      },
    });
    return item.id;
  }

  async function createDraft(options: {
    type: 'OPENING' | 'STOCKTAKE' | 'MANUAL';
    lines: Array<{
      itemId: string;
      countedQty?: string;
      deltaQty?: string;
      unitCostBase?: string;
    }>;
    businessDate?: string;
  }): Promise<AdjustmentSnapshot> {
    const response = await adjustments.handleCreate({
      actor: ACTOR,
      type: options.type,
      businessDate: options.businessDate ?? BUSINESS_DATE,
      lines: options.lines,
    });
    if (!response.ok) {
      throw new Error(`create failed: ${JSON.stringify(response)}`);
    }
    return response.adjustment;
  }

  async function balanceOf(
    itemId: string,
  ): Promise<{ onHand: string; avg: string }> {
    const balance = await prisma.stockBalance.findUniqueOrThrow({
      where: { itemId },
    });
    return {
      onHand: balance.onHand.toString(),
      avg: balance.avgCostBase.toString(),
    };
  }

  /** The movements the document generated, oldest first. */
  function movementsOf(adjustmentId: string) {
    return prisma.stockMovement.findMany({
      where: { sourceType: 'STOCK_ADJUSTMENT', sourceId: adjustmentId },
      orderBy: { id: 'asc' },
    });
  }

  /** The status_history rows of the document, oldest first. */
  function historyOf(adjustmentId: string) {
    return prisma.statusHistory.findMany({
      where: { entityType: 'StockAdjustment', entityId: adjustmentId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  function confirmOk(
    snapshot: AdjustmentSnapshot,
  ): Promise<AdjustmentSnapshot> {
    return adjustments
      .handleConfirm({ actor: ACTOR, adjustmentId: snapshot.adjustmentId })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`confirm failed: ${JSON.stringify(response)}`);
        }
        return response.adjustment;
      });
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

    adjustments = new AdjustmentsRpcHandlers(
      new AdjustmentsService({ prisma }),
    );
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('numbers documents ADJ-YYYY-NNNNNN and restarts at 1 each year', async () => {
    const item = await createItem('RAW_MATERIAL');

    const first = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: item, countedQty: '1' }],
    });
    expect(first.docNo).toBe('ADJ-2026-000001');
    expect(first.status).toBe('DRAFT');
    expect(first.businessDate).toBe(BUSINESS_DATE);
    expect(first.version).toBe(1);

    const second = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: item, countedQty: '1' }],
      businessDate: '2026-12-31',
    });
    expect(second.docNo).toBe('ADJ-2026-000002');

    // The period is the business date's year.
    const nextYear = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: item, countedQty: '1' }],
      businessDate: '2027-01-05',
    });
    expect(nextYear.docNo).toBe('ADJ-2027-000001');

    const got = await adjustments.handleGet({
      adjustmentId: first.adjustmentId,
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.adjustment.docNo).toBe('ADJ-2026-000001');

    const listed = await adjustments.handleList({ type: 'STOCKTAKE' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.adjustments.map((doc) => doc.docNo)).toEqual(
        expect.arrayContaining([
          'ADJ-2026-000001',
          'ADJ-2026-000002',
          'ADJ-2027-000001',
        ]),
      );
    }
  });

  it('runs the go-live OPENING document and sets the weighted average', async () => {
    const raw = await createItem('RAW_MATERIAL'); // A
    const traded = await createItem('TRADED_GOOD'); // B

    const opening = await createDraft({
      type: 'OPENING',
      lines: [
        { itemId: raw, countedQty: '10', unitCostBase: '4' },
        { itemId: traded, countedQty: '6', unitCostBase: '1.5' },
      ],
    });
    const confirmed = await confirmOk(opening);
    expect(confirmed.status).toBe('CONFIRMED');

    // First touch: system 0, the delta is the count.
    const lines = confirmed.lines;
    expect(lines.map((line) => line.systemQty)).toEqual(['0', '0']);
    expect(new Map(lines.map((line) => [line.itemId, line.deltaQty])).get(raw))
      .toBe('10');

    const rawBalance = await balanceOf(raw);
    expect(rawBalance).toEqual({ onHand: '10', avg: '4' });
    const tradedBalance = await balanceOf(traded);
    expect(tradedBalance).toEqual({ onHand: '6', avg: '1.5' });

    const movements = await movementsOf(confirmed.adjustmentId);
    expect(movements).toHaveLength(2);
    expect(movements.every((movement) => movement.type === 'OPENING')).toBe(
      true,
    );
    const rawMovement = movements.find((movement) => movement.itemId === raw);
    expect(rawMovement?.quantity.toString()).toBe('10');
    expect(rawMovement?.unitCostBase.toString()).toBe('4');
    expect(rawMovement?.balanceAfter.toString()).toBe('10');

    // A second OPENING for the same item feeds the weighted average: the
    // system already holds 10 @ 4, the count is 20, so the delta is +10 @ 6:
    // (10 * 4 + 10 * 6) / 20 = 5.
    const more = await createDraft({
      type: 'OPENING',
      lines: [{ itemId: raw, countedQty: '20', unitCostBase: '6' }],
    });
    const moreConfirmed = await confirmOk(more);
    expect(await balanceOf(raw)).toEqual({ onHand: '20', avg: '5' });
    const moreMovement = (await movementsOf(moreConfirmed.adjustmentId))[0];
    expect(moreMovement?.type).toBe('OPENING'); // an OPENING document keeps its type
    expect(moreMovement?.quantity.toString()).toBe('10');
    expect(moreMovement?.unitCostBase.toString()).toBe('6');
    expect(moreMovement?.balanceAfter.toString()).toBe('20');
  });

  it('answers a redelivered confirm without repeating the movements', async () => {
    const traded = await createItem('TRADED_GOOD'); // 6 @ 1.5 from the OPENING

    const manual = await createDraft({
      type: 'MANUAL',
      lines: [{ itemId: traded, deltaQty: '2', unitCostBase: '1.5' }],
    });
    const first = await confirmOk(manual);
    expect(first.version).toBe(2);

    const second = await adjustments.handleConfirm({
      actor: ACTOR,
      adjustmentId: manual.adjustmentId,
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      // The same end state, re-answered: same version, same timestamp.
      expect(second.adjustment.version).toBe(2);
      expect(second.adjustment.confirmedAt).toBe(first.confirmedAt);
    }

    const movements = await movementsOf(manual.adjustmentId);
    expect(movements).toHaveLength(1);
    // A fresh item: the first touch sets both the balance and the average.
    expect(await balanceOf(traded)).toEqual({ onHand: '2', avg: '1.5' });
  });

  it('stocktake lowering one item and raising another moves the balances exactly', async () => {
    const raw = await createItem('RAW_MATERIAL'); // A
    const traded = await createItem('TRADED_GOOD'); // B

    const opening = await createDraft({
      type: 'OPENING',
      lines: [
        { itemId: raw, countedQty: '20', unitCostBase: '5' },
        { itemId: traded, countedQty: '8', unitCostBase: '1.5' },
      ],
    });
    await confirmOk(opening);

    const stocktake = await createDraft({
      type: 'STOCKTAKE',
      lines: [
        { itemId: raw, countedQty: '17' }, // delta -3
        { itemId: traded, countedQty: '11' }, // delta +3, no cost on purpose
      ],
    });
    const confirmed = await confirmOk(stocktake);

    expect(await balanceOf(raw)).toEqual({ onHand: '17', avg: '5' });
    expect(await balanceOf(traded)).toEqual({ onHand: '11', avg: '1.5' });

    const movements = await movementsOf(confirmed.adjustmentId);
    expect(movements).toHaveLength(2);
    expect(movements.every((movement) => movement.type === 'ADJUSTMENT')).toBe(
      true,
    );
    const loss = movements.find((movement) => movement.itemId === raw);
    expect(loss?.quantity.toString()).toBe('-3');
    // An outbound is priced at the current average (rule 2).
    expect(loss?.unitCostBase.toString()).toBe('5');
    const gain = movements.find((movement) => movement.itemId === traded);
    expect(gain?.quantity.toString()).toBe('3');
    // A STOCKTAKE gain without a line cost is stock found at the average.
    expect(gain?.unitCostBase.toString()).toBe('1.5');

    const lines = confirmed.lines;
    const byItem = new Map(lines.map((line) => [line.itemId, line]));
    expect(byItem.get(raw)?.systemQty).toBe('20');
    expect(byItem.get(raw)?.deltaQty).toBe('-3');
    expect(byItem.get(traded)?.systemQty).toBe('8');
    expect(byItem.get(traded)?.deltaQty).toBe('3');
  });

  it('generates no movement for a count that matches the system', async () => {
    const raw = await createItem('RAW_MATERIAL'); // 20 @ 5 from the OPENING
    await confirmOk(
      await createDraft({
        type: 'OPENING',
        lines: [{ itemId: raw, countedQty: '20', unitCostBase: '5' }],
      }),
    );

    const match = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: raw, countedQty: '20' }],
    });
    const confirmed = await confirmOk(match);

    expect(await movementsOf(confirmed.adjustmentId)).toHaveLength(0);
    const line = confirmed.lines[0];
    expect(line.systemQty).toBe('20');
    expect(line.deltaQty).toBe('0');
    expect(await balanceOf(raw)).toEqual({ onHand: '20', avg: '5' });
  });

  it('refuses a confirmation that would take a strict item negative', async () => {
    const traded = await createItem('TRADED_GOOD');
    await confirmOk(
      await createDraft({
        type: 'OPENING',
        lines: [{ itemId: traded, countedQty: '5', unitCostBase: '2' }],
      }),
    );

    const draft = await createDraft({
      type: 'MANUAL',
      lines: [{ itemId: traded, deltaQty: '-8' }],
    });
    const response = await adjustments.handleConfirm({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
    });

    // The refusal is typed, the whole confirm rolls back.
    expect(response).toEqual({
      ok: false,
      reason: 'insufficient_stock',
      shortages: [{ itemId: traded, requested: '-8', available: '5' }],
    });
    const still = await adjustments.handleGet({
      adjustmentId: draft.adjustmentId,
    });
    if (still.ok) expect(still.adjustment.status).toBe('DRAFT');
    expect(await movementsOf(draft.adjustmentId)).toHaveLength(0);
    expect(await balanceOf(traded)).toEqual({ onHand: '5', avg: '2' });  });

  it('cancels a confirmed document by reversing its movements exactly once', async () => {
    const traded = await createItem('TRADED_GOOD'); // 11 @ 1.5 after the stocktake
    await confirmOk(
      await createDraft({
        type: 'OPENING',
        lines: [{ itemId: traded, countedQty: '11', unitCostBase: '1.5' }],
      }),
    );
    const manual = await createDraft({
      type: 'MANUAL',
      lines: [{ itemId: traded, deltaQty: '2', unitCostBase: '1.5' }],
    });
    await confirmOk(manual);
    expect(await balanceOf(traded)).toEqual({ onHand: '13', avg: '1.5' });

    const cancelled = await adjustments.handleCancel({
      actor: ACTOR,
      adjustmentId: manual.adjustmentId,
      reason: 'entered against the wrong item',
    });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.adjustment.status).toBe('CANCELLED');
      expect(cancelled.adjustment.cancelReason).toBe(
        'entered against the wrong item',
      );
    }

    // One reversal per applied movement: the +2 is undone.
    expect(await balanceOf(traded)).toEqual({ onHand: '11', avg: '1.5' });
    const movements = await movementsOf(manual.adjustmentId);
    expect(movements).toHaveLength(2);
    const original = movements.find((movement) => movement.reversalOfId === null);
    const reversal = movements.find((movement) => movement.reversalOfId !== null);
    expect(reversal?.reversalOfId).toBe(original?.id);
    expect(reversal?.type).toBe(original?.type); // the original's type
    expect(reversal?.quantity.toString()).toBe('-2');
    expect(reversal?.idempotencyKey.endsWith(':REV')).toBe(true);

    // A redelivered cancel re-answers the end state without a second reversal.
    const cancelledVersion = cancelled.ok ? cancelled.adjustment.version : 0;
    const again = await adjustments.handleCancel({
      actor: ACTOR,
      adjustmentId: manual.adjustmentId,
      reason: 'redelivered',
    });
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.adjustment.version).toBe(cancelledVersion);
    }
    expect(await movementsOf(manual.adjustmentId)).toHaveLength(2);
    expect(await balanceOf(traded)).toEqual({ onHand: '11', avg: '1.5' });

    // The history carries the whole life: DRAFT → CONFIRMED → CANCELLED.
    const history = await historyOf(manual.adjustmentId);
    expect(history.map((row) => row.toStatus)).toEqual([
      'DRAFT',
      'CONFIRMED',
      'CANCELLED',
    ]);
  });

  it('cancels a draft without touching the ledger, and refuses later edits', async () => {
    const raw = await createItem('RAW_MATERIAL');
    const draft = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: raw, countedQty: '99' }],
    });

    const cancelled = await adjustments.handleCancel({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
    });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) expect(cancelled.adjustment.status).toBe('CANCELLED');
    expect(await movementsOf(draft.adjustmentId)).toHaveLength(0);

    const confirm = await adjustments.handleConfirm({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
    });
    expect(confirm).toEqual({ ok: false, reason: 'not_draft' });

    const update = await adjustments.handleUpdate({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
      lines: [{ itemId: raw, countedQty: '1' }],
    });
    expect(update).toEqual({ ok: false, reason: 'not_draft' });
  });

  it('edits a draft: replaces the lines, checks the version, refuses bad lines', async () => {
    const raw = await createItem('RAW_MATERIAL');
    const traded = await createItem('TRADED_GOOD');
    const draft = await createDraft({
      type: 'STOCKTAKE',
      lines: [{ itemId: raw, countedQty: '5' }],
    });
    const oldLineId = draft.lines[0].lineId;

    const replaced = await adjustments.handleUpdate({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
      expectedVersion: 1,
      lines: [
        { itemId: raw, countedQty: '7' },
        { itemId: traded, countedQty: '2' },
      ],
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.adjustment.version).toBe(2);
      expect(replaced.adjustment.lines).toHaveLength(2);
      expect(replaced.adjustment.lines.map((line) => line.lineId)).not.toContain(
        oldLineId,
      );
      expect(
        replaced.adjustment.lines.find((line) => line.itemId === raw)?.countedQty,
      ).toBe('7');
    }

    const stale = await adjustments.handleUpdate({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
      expectedVersion: 1,
      reason: 'stale',
    });
    expect(stale).toEqual({ ok: false, reason: 'version_conflict' });

    // A STOCKTAKE line cannot enter the delta directly: the document's type is
    // immutable and the delta is computed at confirm.
    const badLine = await adjustments.handleUpdate({
      actor: ACTOR,
      adjustmentId: draft.adjustmentId,
      lines: [{ itemId: raw, deltaQty: '5' }],
    });
    expect(badLine).toEqual({ ok: false, reason: 'invalid_line' });
  });

  it('throws the per-type line rules of the contracts as ZodError', async () => {
    const item = await createItem('RAW_MATERIAL');

    // A MANUAL line enters deltaQty directly; a positive one needs a cost.
    await expect(
      adjustments.handleCreate({
        actor: ACTOR,
        type: 'MANUAL',
        businessDate: BUSINESS_DATE,
        lines: [{ itemId: item, deltaQty: '3' }],
      }),
    ).rejects.toThrow(ZodError);

    // An OPENING line carries the count and its cost.
    await expect(
      adjustments.handleCreate({
        actor: ACTOR,
        type: 'OPENING',
        businessDate: BUSINESS_DATE,
        lines: [{ itemId: item, countedQty: '3' }],
      }),
    ).rejects.toThrow(ZodError);

    // A counted line cannot carry the delta — it is computed at confirm.
    await expect(
      adjustments.handleCreate({
        actor: ACTOR,
        type: 'STOCKTAKE',
        businessDate: BUSINESS_DATE,
        lines: [{ itemId: item, countedQty: '3', deltaQty: '1' }],
      }),
    ).rejects.toThrow(ZodError);

    // A MANUAL line cannot carry a count.
    await expect(
      adjustments.handleCreate({
        actor: ACTOR,
        type: 'MANUAL',
        businessDate: BUSINESS_DATE,
        lines: [{ itemId: item, deltaQty: '-1', countedQty: '3' }],
      }),
    ).rejects.toThrow(ZodError);
  });
});
