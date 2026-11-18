import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PRODUCTION_RUN_COMPLETED_EVENT } from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { ItemsResolver, ResolvedItem } from '../src/boms/bom.service.js';
import { RunService } from '../src/runs/run.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const PRODUCT_A = '0190f0aa-0000-7000-8000-0000000000b1';
const PRODUCT_B = '0190f0aa-0000-7000-8000-0000000000b2';
const PRODUCT_C = '0190f0aa-0000-7000-8000-0000000000b3';
const STEEL = '0190f0aa-0000-7000-8000-0000000000c1';
const PAINT = '0190f0aa-0000-7000-8000-0000000000c2';

/**
 * M3.3 verification of docs/tasks/m3.md: a run of two products planned from
 * their recipes (weights 132 and 35, steel 131, paint 37), completion writing
 * `production.run.completed.v1` in its transaction, and a completed run that
 * refuses edits.
 */
describe('production runs (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let service: RunService;
  let bomA: string;
  let bomB: string;

  const catalogue = new Map<string, ResolvedItem>([
    [PRODUCT_A, { itemId: PRODUCT_A, sku: 'TANK-1000', name: 'Tank 1000 L', unitCode: 'PCS' }],
    [PRODUCT_B, { itemId: PRODUCT_B, sku: 'TANK-2000', name: 'Tank 2000 L', unitCode: 'PCS' }],
    [PRODUCT_C, { itemId: PRODUCT_C, sku: 'TANK-3000', name: 'Tank 3000 L', unitCode: 'PCS' }],
  ]);

  const resolver: ItemsResolver = {
    async resolve(itemId: string) {
      const item = catalogue.get(itemId);
      return item === undefined
        ? { ok: false, reason: 'not_found' }
        : { ok: true, item };
    },
  };

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'production'],
      {
        cwd: repoRoot,
        env: { ...process.env, PRODUCTION_DATABASE_URL: postgres.url },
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
    service = new RunService({ prisma, outbox: new OutboxService(), items: resolver });

    const a = await prisma.bom.create({
      data: {
        itemId: PRODUCT_A,
        itemSku: 'TANK-1000',
        itemName: 'Tank 1000 L',
        version: 1,
        status: 'ACTIVE',
        lines: {
          create: [
            {
              materialItemId: STEEL,
              materialSku: 'STEEL',
              materialName: 'Steel sheet',
              unitCode: 'KG',
              quantityPerUnit: '10',
            },
            {
              materialItemId: PAINT,
              materialSku: 'PAINT',
              materialName: 'Paint',
              unitCode: 'L',
              quantityPerUnit: '1',
            },
          ],
        },
      },
    });
    bomA = a.id;

    const b = await prisma.bom.create({
      data: {
        itemId: PRODUCT_B,
        itemSku: 'TANK-2000',
        itemName: 'Tank 2000 L',
        version: 1,
        status: 'ACTIVE',
        lines: {
          create: [
            {
              materialItemId: STEEL,
              materialSku: 'STEEL',
              materialName: 'Steel sheet',
              unitCode: 'KG',
              quantityPerUnit: '2',
              wastePercent: '10',
            },
            {
              materialItemId: PAINT,
              materialSku: 'PAINT',
              materialName: 'Paint',
              unitCode: 'L',
              quantityPerUnit: '5',
            },
          ],
        },
      },
    });
    bomB = b.id;
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('plans the weights and material quantities of a two-product run', async () => {
    const created = await service.create({
      actor: ACTOR,
      businessDate: '2026-03-04',
      outputs: [
        { bomId: bomA, goodQty: '10', rejectQty: '2' },
        { bomId: bomB, goodQty: '5' },
      ],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    expect(created.run.status).toBe('PLANNED');
    expect(created.run.inventoryStatus).toBe('NOT_REQUIRED');
    expect(created.run.runNo).toMatch(/^PRD-2026-\d{6}$/);
    expect(created.run.businessDate).toBe('2026-03-04');

    // Rule 1: (good + reject) x the recipe's quantity per unit.
    expect(
      created.run.outputs.map((output) => [
        output.itemSku,
        output.allocationWeight,
        output.unitCode,
        output.bomId,
      ]),
    ).toEqual([
      ['TANK-1000', '132', 'PCS', bomA],
      ['TANK-2000', '35', 'PCS', bomB],
    ]);

    // Waste is planned into the consumption; actual starts at the plan.
    expect(
      created.run.materials.map((material) => [
        material.materialSku,
        material.plannedQty,
        material.actualQty,
      ]),
    ).toEqual([
      ['PAINT', '37', '37'],
      ['STEEL', '131', '131'],
    ]);
  });

  it('completes in one transaction: status, history and the event', async () => {
    const created = await service.create({
      actor: ACTOR,
      businessDate: '2026-03-05',
      outputs: [{ bomId: bomA, goodQty: '4' }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    // The supervisor corrects the steel consumption before completion.
    const edited = await service.update({
      actor: ACTOR,
      runId: created.run.runId,
      materials: [{ materialItemId: STEEL, actualQty: '45' }],
    });
    if (!edited.ok) {
      throw new Error(`update failed: ${edited.reason}`);
    }
    expect(edited.run.materials.find((m) => m.materialSku === 'STEEL')?.actualQty).toBe(
      '45',
    );

    const completed = await service.complete({
      actor: ACTOR,
      runId: created.run.runId,
    });
    if (!completed.ok) {
      throw new Error(`complete failed: ${completed.reason}`);
    }
    expect(completed.run.status).toBe('COMPLETED');
    expect(completed.run.inventoryStatus).toBe('PENDING');
    expect(completed.run.completedAt).not.toBeNull();

    const events = await prisma.outboxEvent.findMany({
      where: { aggregateId: created.run.runId },
    });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(PRODUCTION_RUN_COMPLETED_EVENT);
    expect(events[0].aggregateType).toBe('ProductionRun');
    // The outbox row's payload is the envelope's data (the envelope carries
    // the routing and the actor; the row carries what consumers read).
    const payload = events[0].payload as {
      runId: string;
      businessDate: string;
      extraCostBase: string;
      materials: Array<{ materialItemId: string; actualQty: string }>;
      outputs: Array<{
        itemId: string;
        goodQty: string;
        rejectQty: string;
        allocationWeight: string;
      }>;
    };
    expect(payload.runId).toBe(created.run.runId);
    expect(payload.businessDate).toBe('2026-03-05');
    expect(payload.extraCostBase).toBe('0');
    expect(payload.materials).toContainEqual({
      materialItemId: STEEL,
      actualQty: '45',
    });
    expect(payload.outputs).toEqual([
      { itemId: PRODUCT_A, goodQty: '4', rejectQty: '0', allocationWeight: '44' },
    ]);

    const history = await prisma.statusHistory.findMany({
      where: { entityType: 'ProductionRun', entityId: created.run.runId },
      orderBy: { createdAt: 'asc' },
    });
    expect(history.map((row) => [row.fromStatus, row.toStatus])).toEqual([
      [null, 'PLANNED'],
      ['PLANNED', 'COMPLETED'],
    ]);

    // A completed run cannot be edited, and completing it again writes no
    // second event.
    expect(
      await service.update({
        actor: ACTOR,
        runId: created.run.runId,
        note: 'late edit',
      }),
    ).toEqual({ ok: false, reason: 'not_editable' });
    expect(
      await service.complete({ actor: ACTOR, runId: created.run.runId }),
    ).toEqual({ ok: false, reason: 'not_completable' });
    expect(
      await prisma.outboxEvent.count({ where: { aggregateId: created.run.runId } }),
    ).toBe(1);
  });

  it('rolls the completion back when the outbox write fails', async () => {
    const created = await service.create({
      actor: ACTOR,
      businessDate: '2026-03-05',
      outputs: [{ bomId: bomA, goodQty: '3' }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    const failing = new RunService({
      prisma,
      outbox: {
        add: async () => {
          throw new Error('outbox down');
        },
      } as unknown as OutboxService,
      items: resolver,
    });
    await expect(
      failing.complete({ actor: ACTOR, runId: created.run.runId }),
    ).rejects.toThrow(/outbox down/);

    // Status, history and event are one unit of work: none of them moved.
    const row = await prisma.productionRun.findUniqueOrThrow({
      where: { id: created.run.runId },
    });
    expect(row.status).toBe('PLANNED');
    expect(row.inventoryStatus).toBe('NOT_REQUIRED');
    expect(
      await prisma.statusHistory.count({
        where: {
          entityType: 'ProductionRun',
          entityId: created.run.runId,
          toStatus: 'COMPLETED',
        },
      }),
    ).toBe(0);
    expect(
      await prisma.outboxEvent.count({
        where: { aggregateId: created.run.runId },
      }),
    ).toBe(0);
  });

  it('refuses a recipe that is not ACTIVE', async () => {
    const draft = await prisma.bom.create({
      data: {
        itemId: PRODUCT_C,
        itemSku: 'TANK-3000',
        itemName: 'Tank 3000 L',
        version: 1,
        status: 'DRAFT',
        lines: {
          create: [
            {
              materialItemId: STEEL,
              materialSku: 'STEEL',
              materialName: 'Steel sheet',
              unitCode: 'KG',
              quantityPerUnit: '7',
            },
          ],
        },
      },
    });

    const refused = await service.create({
      actor: ACTOR,
      outputs: [{ bomId: draft.id, goodQty: '1' }],
    });
    expect(refused).toMatchObject({
      ok: false,
      reason: 'recipe_not_active',
      itemIds: [draft.id],
    });
  });

  it('runs the lifecycle through start and cancel', async () => {
    const created = await service.create({
      actor: ACTOR,
      businessDate: '2026-03-06',
      outputs: [{ bomId: bomB, goodQty: '2' }],
      materials: [{ materialItemId: STEEL, actualQty: '4.5' }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    expect(
      created.run.materials.find((m) => m.materialSku === 'STEEL')?.actualQty,
    ).toBe('4.5');

    const started = await service.start({ actor: ACTOR, runId: created.run.runId });
    if (!started.ok) {
      throw new Error(`start failed: ${started.reason}`);
    }
    expect(started.run.status).toBe('IN_PROGRESS');
    expect(started.run.startedAt).not.toBeNull();
    // Starting twice is idempotent, not a second history row.
    expect(
      (await service.start({ actor: ACTOR, runId: created.run.runId })).ok,
    ).toBe(true);

    const cancelled = await service.cancel({
      actor: ACTOR,
      runId: created.run.runId,
      reason: 'machine down',
    });
    if (!cancelled.ok) {
      throw new Error(`cancel failed: ${cancelled.reason}`);
    }
    expect(cancelled.run.status).toBe('CANCELLED');
    expect(cancelled.run.note).toBeNull();
    expect(cancelled.run.cancelReason).toBe('machine down');
    expect(cancelled.run.cancelledBy).toBe(ACTOR.userId);
    expect(cancelled.run.cancelledAt).not.toBeNull();

    expect(
      await service.complete({ actor: ACTOR, runId: created.run.runId }),
    ).toEqual({ ok: false, reason: 'not_completable' });
    expect(
      await prisma.outboxEvent.count({ where: { aggregateId: created.run.runId } }),
    ).toBe(0);
  });

  it('refuses a stale expectedVersion with version_conflict', async () => {
    const created = await service.create({
      actor: ACTOR,
      businessDate: '2026-03-07',
      outputs: [{ bomId: bomA, goodQty: '2' }],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    expect(
      await service.update({
        actor: ACTOR,
        runId: created.run.runId,
        note: 'stale edit',
        expectedVersion: created.run.version + 1,
      }),
    ).toEqual({ ok: false, reason: 'version_conflict' });

    const fresh = await service.update({
      actor: ACTOR,
      runId: created.run.runId,
      note: 'fresh edit',
      expectedVersion: created.run.version,
    });
    if (!fresh.ok) {
      throw new Error(`update failed: ${fresh.reason}`);
    }
    expect(fresh.run.version).toBe(created.run.version + 1);
    expect(fresh.run.note).toBe('fresh edit');
  });

  it('answers not_found for an unknown run', async () => {
    expect(
      await service.get({ runId: '0190f0aa-0000-7000-8000-0000000000ff' }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});
