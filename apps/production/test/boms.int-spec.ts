import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  BomService,
  type ItemsResolver,
  type ResolvedItem,
} from '../src/boms/bom.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const PRODUCT = '0190f0aa-0000-7000-8000-0000000000a1';
const PRODUCT_C = '0190f0aa-0000-7000-8000-0000000000a6';
const PRODUCT_D = '0190f0aa-0000-7000-8000-0000000000a7';
const STEEL = '0190f0aa-0000-7000-8000-0000000000a2';
const PAINT = '0190f0aa-0000-7000-8000-0000000000a3';
const RETIRED = '0190f0aa-0000-7000-8000-0000000000a4';
const NOWHERE = '0190f0aa-0000-7000-8000-0000000000a5';

/**
 * M3.2 verification of docs/tasks/m3.md: a DRAFT recipe with inventory's
 * snapshots, activation archiving the previous ACTIVE version, an old run
 * keeping the version it used, and an ARCHIVED material refused in a new
 * recipe.
 */
describe('recipes (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let service: BomService;

  const catalogue = new Map<string, ResolvedItem>([
    [PRODUCT, { itemId: PRODUCT, sku: 'TANK-1000', name: 'Tank 1000 L', unitCode: 'PCS' }],
    [PRODUCT_C, { itemId: PRODUCT_C, sku: 'TANK-2000', name: 'Tank 2000 L', unitCode: 'PCS' }],
    [PRODUCT_D, { itemId: PRODUCT_D, sku: 'TANK-3000', name: 'Tank 3000 L', unitCode: 'PCS' }],
    [STEEL, { itemId: STEEL, sku: 'STEEL', name: 'Steel sheet', unitCode: 'KG' }],
    [PAINT, { itemId: PAINT, sku: 'PAINT', name: 'Paint', unitCode: 'L' }],
  ]);

  const resolver: ItemsResolver = {
    async resolve(itemId: string) {
      if (itemId === RETIRED) {
        return { ok: false, reason: 'archived' };
      }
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
    service = new BomService({ prisma, items: resolver });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates a DRAFT with the snapshots inventory gave', async () => {
    const created = await service.create({
      actor: ACTOR,
      itemId: PRODUCT,
      name: 'Tank 1000 L',
      lines: [
        { materialItemId: STEEL, quantityPerUnit: '12.5', wastePercent: '2' },
        { materialItemId: PAINT, quantityPerUnit: '0.75' },
      ],
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    expect(created.bom.status).toBe('DRAFT');
    expect(created.bom.version).toBe(1);
    expect(created.bom.itemSku).toBe('TANK-1000');
    expect(created.bom.itemName).toBe('Tank 1000 L');
    expect(
      created.bom.lines.map((line) => [
        line.materialSku,
        line.materialName,
        line.unitCode,
        line.quantityPerUnit,
        line.wastePercent,
      ]),
    ).toEqual([
      ['PAINT', 'Paint', 'L', '0.75', '0'],
      ['STEEL', 'Steel sheet', 'KG', '12.5', '2'],
    ]);
  });

  it('refuses a duplicate material, an archived material and an unknown one', async () => {
    const duplicate = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_C,
      lines: [
        { materialItemId: STEEL, quantityPerUnit: '1' },
        { materialItemId: STEEL, quantityPerUnit: '2' },
      ],
    });
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok === false) {
      expect(duplicate.reason).toBe('duplicate_material');
      expect(duplicate.itemIds).toEqual([STEEL]);
    }

    const archived = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_C,
      lines: [{ materialItemId: RETIRED, quantityPerUnit: '1' }],
    });
    expect(archived).toMatchObject({
      ok: false,
      reason: 'archived_item',
      itemIds: [RETIRED],
    });

    const unknown = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_C,
      lines: [{ materialItemId: NOWHERE, quantityPerUnit: '1' }],
    });
    expect(unknown).toMatchObject({
      ok: false,
      reason: 'unknown_item',
      itemIds: [NOWHERE],
    });
  });

  it('activates a recipe, archives the previous one and keeps old runs on their version', async () => {
    const first = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_C,
      lines: [{ materialItemId: STEEL, quantityPerUnit: '10' }],
    });
    if (!first.ok) {
      throw new Error(`create failed: ${first.reason}`);
    }
    const active1 = await service.activate({ actor: ACTOR, bomId: first.bom.bomId });
    if (!active1.ok) {
      throw new Error(`activate failed: ${active1.reason}`);
    }
    expect(active1.bom.status).toBe('ACTIVE');
    expect(active1.bom.activatedAt).not.toBeNull();

    // Activating again is idempotent, not a second archive or a new version.
    const again = await service.activate({ actor: ACTOR, bomId: first.bom.bomId });
    expect(again.ok).toBe(true);

    // A run that used version 1 exists before version 2 is activated.
    const equipment = await prisma.equipment.create({
      data: { code: 'MOLD-V1', name: 'Mold V1', type: 'MOLD' },
    });
    const run = await prisma.productionRun.create({
      data: { runNo: 'PRD-2026-000101', equipmentId: equipment.id },
    });
    await prisma.productionRunOutput.create({
      data: {
        runId: run.id,
        lineNo: 1,
        itemId: PRODUCT,
        itemSku: 'TANK-1000',
        itemName: 'Tank 1000 L',
        unitCode: 'PCS',
        bomId: first.bom.bomId,
        goodQty: '5',
      },
    });

    const second = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_C,
      lines: [{ materialItemId: STEEL, quantityPerUnit: '11' }],
    });
    if (!second.ok) {
      throw new Error(`create failed: ${second.reason}`);
    }
    expect(second.bom.version).toBe(2);
    expect(second.bom.status).toBe('DRAFT');

    const active2 = await service.activate({
      actor: ACTOR,
      bomId: second.bom.bomId,
    });
    if (!active2.ok) {
      throw new Error(`activate failed: ${active2.reason}`);
    }
    expect(active2.bom.status).toBe('ACTIVE');

    const versions = await service.list({
      itemId: PRODUCT_C,
      limit: 50,
      offset: 0,
    });
    expect(versions.boms.map((bom) => [bom.version, bom.status])).toEqual([
      [2, 'ACTIVE'],
      [1, 'ARCHIVED'],
    ]);
    // Exactly one ACTIVE recipe per product survives the switch.
    expect(versions.boms.filter((bom) => bom.status === 'ACTIVE')).toHaveLength(1);

    // The old run still points at version 1, which is now ARCHIVED — that is
    // the point of versioning: history is not rewritten.
    const output = await prisma.productionRunOutput.findFirstOrThrow({
      where: { runId: run.id },
    });
    expect(output.bomId).toBe(first.bom.bomId);
    const usedVersion = await prisma.bom.findUniqueOrThrow({
      where: { id: output.bomId! },
    });
    expect(usedVersion.version).toBe(1);
    expect(usedVersion.status).toBe('ARCHIVED');
  });

  it('edits only a draft and refuses an archived recipe', async () => {
    const draft = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_D,
      lines: [{ materialItemId: STEEL, quantityPerUnit: '3' }],
    });
    if (!draft.ok) {
      throw new Error(`create failed: ${draft.reason}`);
    }

    const updated = await service.update({
      actor: ACTOR,
      bomId: draft.bom.bomId,
      name: 'Revised',
      lines: [{ materialItemId: PAINT, quantityPerUnit: '1.5' }],
    });
    if (!updated.ok) {
      throw new Error(`update failed: ${updated.reason}`);
    }
    expect(updated.bom.name).toBe('Revised');
    expect(updated.bom.lines.map((line) => line.materialSku)).toEqual(['PAINT']);

    // An ACTIVE recipe is history: it is edited by making the next version.
    const activated = await service.activate({
      actor: ACTOR,
      bomId: draft.bom.bomId,
    });
    expect(activated.ok).toBe(true);
    const editActive = await service.update({
      actor: ACTOR,
      bomId: draft.bom.bomId,
      name: 'Rewrite history',
    });
    expect(editActive).toEqual({ ok: false, reason: 'not_draft' });

    const next = await service.create({
      actor: ACTOR,
      itemId: PRODUCT_D,
      lines: [{ materialItemId: STEEL, quantityPerUnit: '4' }],
    });
    if (!next.ok) {
      throw new Error(`create failed: ${next.reason}`);
    }
    await service.activate({ actor: ACTOR, bomId: next.bom.bomId });

    const reactivate = await service.activate({
      actor: ACTOR,
      bomId: draft.bom.bomId,
    });
    expect(reactivate).toEqual({ ok: false, reason: 'archived' });
  });

  it('answers not_found for an unknown recipe', async () => {
    expect(
      await service.activate({
        actor: ACTOR,
        bomId: '0190f0aa-0000-7000-8000-0000000000ff',
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(
      await service.get({ bomId: '0190f0aa-0000-7000-8000-0000000000ff' }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});
