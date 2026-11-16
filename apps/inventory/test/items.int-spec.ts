import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

// Relative imports on purpose: the test exercises the inventory service's OWN
// catalogue (the M1.1 pattern of record).
import { CategoriesService } from '../src/catalog/categories.service.js';
import { ItemsService } from '../src/catalog/items.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  CategoriesRpcHandlers,
  ItemsRpcHandlers,
} from '../src/rpc/catalog-rpc.handlers.js';

/** A valid actor id (the audit columns are uuids; nothing authenticates it). */
const ACTOR = { userId: '0190f0aa-0000-7000-8000-000000000001' };

/**
 * Real Arabic text for the name search, written as Unicode escapes so this
 * file carries no non-Latin letters (the repository's source rule). The bytes
 * the database receives are ordinary Arabic: "tank water" and "tank".
 */
const TANK_WATER_NAME = '\u062e\u0632\u0627\u0646 \u0645\u0627\u0621';
const TANK_NAME_PART = '\u062e\u0632\u0627\u0646';

/**
 * M2.2 verification (docs/tasks/m2.md): items CRUD with tank specs,
 * categories, the catalogue search over an Arabic name, `sku`/`unitCode`
 * immutability once a movement exists, archiving instead of deleting, the
 * `inventory.items.resolve` answer for an archived item, and the
 * `inventory.item.changed.v1` outbox rows each write commits.
 */
describe('inventory items and categories (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let items: ItemsRpcHandlers;
  let categories: CategoriesRpcHandlers;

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

  /** The outbox rows of an item, oldest first (payload = the event data). */
  function outboxRows(
    itemId: string,
  ): Promise<Array<{ type: string; payload: { changeType?: string } }>> {
    return prisma.$queryRaw`
      SELECT type, payload FROM outbox_events
      WHERE aggregate_id = ${itemId}::uuid
      ORDER BY occurred_at`;
  }

  /** Gives the item one OPENING movement (the ledger's immutability rule is
   * about "has a movement", not about which one). */
  async function giveMovement(itemId: string): Promise<void> {
    await prisma.stockMovement.create({
      data: {
        itemId,
        type: 'OPENING',
        quantity: '10.000',
        unitCostBase: '0.000000',
        valueBase: '0.0000',
        balanceAfter: '10.000',
        avgCostAfter: '0.000000',
        sourceType: 'STOCK_ADJUSTMENT',
        sourceId: '0190f0aa-0000-7000-8000-00000000aaaa',
        idempotencyKey: `STOCK_ADJUSTMENT:opening:${itemId}:1`,
        businessDate: new Date('2026-01-01'),
      },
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

    items = new ItemsRpcHandlers(
      new ItemsService({ prisma, outbox: new OutboxService() }),
    );
    categories = new CategoriesRpcHandlers(
      new CategoriesService({ prisma }),
    );
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates a tank with its specs and publishes inventory.item.changed', async () => {
    const response = await items.handleCreate({
      actor: ACTOR,
      sku: 'TANK-1000-V-BLUE',
      type: 'FINISHED_GOOD',
      name: TANK_WATER_NAME,
      unitCode: 'PCS',
      tankSpec: {
        capacityLiters: 1000,
        shape: 'VERTICAL_CYLINDER',
        color: 'Blue',
        layers: 2,
      },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.item.sku).toBe('TANK-1000-V-BLUE');
    expect(response.item.tankSpec?.capacityLiters).toBe(1000);
    expect(response.item.tankSpec?.shape).toBe('VERTICAL_CYLINDER');
    expect(response.item.tankSpec?.layers).toBe(2);
    expect(response.item.unitName.length).toBeGreaterThan(0);

    const rows = await outboxRows(response.item.itemId);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('inventory.item.changed.v1');
    expect(rows[0].payload.changeType).toBe('CREATED');
  });

  it('refuses a FINISHED_GOOD without specs', async () => {
    await expect(
      items.handleCreate({
        actor: ACTOR,
        sku: 'TANK-WITHOUT-SPECS',
        type: 'FINISHED_GOOD',
        name: 'Tank without specs',
        unitCode: 'PCS',
      }),
    ).rejects.toThrow();
  });

  it('derives allowNegative from the item type', async () => {
    const raw = await items.handleCreate({
      actor: ACTOR,
      sku: 'STEEL-SHEET',
      type: 'RAW_MATERIAL',
      name: 'Steel sheet',
      unitCode: 'KG',
    });
    expect(raw.ok).toBe(true);
    if (raw.ok) {
      expect(raw.item.allowNegative).toBe(true);
    }

    const traded = await items.handleCreate({
      actor: ACTOR,
      sku: 'HOSE-2M',
      type: 'TRADED_GOOD',
      name: 'Hose 2m',
      unitCode: 'PCS',
    });
    expect(traded.ok).toBe(true);
    if (traded.ok) {
      expect(traded.item.allowNegative).toBe(false);
    }
  });

  it('finds an item by part of its Arabic name, and by SKU', async () => {
    const byName = await items.handleList({ search: TANK_NAME_PART });
    expect(byName.items.map((item) => item.sku)).toContain('TANK-1000-V-BLUE');

    const bySku = await items.handleList({ search: 'hose-2m' });
    expect(bySku.items.map((item) => item.sku)).toEqual(['HOSE-2M']);
  });

  it('filters the catalogue by type, capacity and color', async () => {
    const byFacets = await items.handleList({
      type: 'FINISHED_GOOD',
      capacityLiters: 1000,
      color: 'Blue',
    });
    expect(byFacets.total).toBe(1);
    expect(byFacets.items[0].sku).toBe('TANK-1000-V-BLUE');
  });

  it('refuses a SKU or unit change once the item has a movement', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'MOVE-ME',
      type: 'RAW_MATERIAL',
      name: 'Moved item',
      unitCode: 'KG',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await giveMovement(created.item.itemId);

    const skuChange = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      sku: 'MOVE-ME-2',
    });
    expect(skuChange).toEqual({ ok: false, reason: 'sku_immutable' });

    const unitChange = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      unitCode: 'TON',
    });
    expect(unitChange).toEqual({ ok: false, reason: 'unit_immutable' });

    // A harmless edit is still allowed and bumps the version.
    const renamed = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      name: 'Moved item (renamed)',
    });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.item.version).toBe(2);
    }
  });

  it('refuses a stale expectedVersion', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'VERSIONED',
      type: 'RAW_MATERIAL',
      name: 'Versioned item',
      unitCode: 'KG',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const first = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      expectedVersion: 1,
      name: 'Versioned item v2',
    });
    expect(first.ok).toBe(true);

    const stale = await items.handleUpdate({
      actor: ACTOR,
      itemId: created.item.itemId,
      expectedVersion: 1,
      name: 'Versioned item v3',
    });
    expect(stale).toEqual({ ok: false, reason: 'version_conflict' });
  });

  it('lets exactly one of two concurrent updates with the same expectedVersion through', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'RACE-VERSION',
      type: 'RAW_MATERIAL',
      name: 'Race version',
      unitCode: 'KG',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Both read version 1 before either writes; the check must be decided
    // under the row lock, so the loser sees the winner's version 2.
    const [first, second] = await Promise.all([
      items.handleUpdate({
        actor: ACTOR,
        itemId: created.item.itemId,
        expectedVersion: 1,
        name: 'Race v2 from A',
      }),
      items.handleUpdate({
        actor: ACTOR,
        itemId: created.item.itemId,
        expectedVersion: 1,
        name: 'Race v2 from B',
      }),
    ]);

    const answers = [first, second];
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok)).toEqual([
      { ok: false, reason: 'version_conflict' },
    ]);
    // The winner's UPDATED event committed exactly once, with its row.
    const rows = await outboxRows(created.item.itemId);
    expect(
      rows.filter((row) => row.payload.changeType === 'UPDATED'),
    ).toHaveLength(1);
  });

  it('archives instead of deleting, answers "archived" on resolve, and is idempotent', async () => {
    const created = await items.handleCreate({
      actor: ACTOR,
      sku: 'ARCHIVE-ME',
      type: 'TRADED_GOOD',
      name: 'Archived item',
      unitCode: 'PCS',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const itemId = created.item.itemId;

    const archived = await items.handleArchive({ actor: ACTOR, itemId });
    expect(archived.ok).toBe(true);
    if (archived.ok) {
      expect(archived.item.isActive).toBe(false);
    }

    const resolved = await items.handleResolve({ itemId });
    expect(resolved).toEqual({ ok: false, reason: 'archived' });

    // Still there for the ledger, hidden from the catalogue.
    const listed = await items.handleList({});
    expect(listed.items.map((item) => item.sku)).not.toContain('ARCHIVE-ME');

    // A second archive is the same end state and publishes no second event.
    const again = await items.handleArchive({ actor: ACTOR, itemId });
    expect(again.ok).toBe(true);
    const rows = await outboxRows(itemId);
    expect(
      rows.filter((row) => row.payload.changeType === 'ARCHIVED'),
    ).toHaveLength(1);
  });

  it('answers not_found for an unknown item', async () => {
    const resolved = await items.handleResolve({
      itemId: '0190f0aa-0000-7000-8000-00000000dead',
    });
    expect(resolved).toEqual({ ok: false, reason: 'not_found' });
  });

  it('creates, updates and lists categories', async () => {
    const created = await categories.handleCreate({
      actor: ACTOR,
      name: 'Tanks',
      sortOrder: 10,
    });
    expect(created.ok).toBe(true);

    const updated = await categories.handleUpdate({
      actor: ACTOR,
      categoryId: created.category.categoryId,
      nameEn: 'Water tanks',
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.category.nameEn).toBe('Water tanks');
    }

    const list = await categories.handleList({});
    expect(list.total).toBe(1);
    expect(list.categories[0].name).toBe('Tanks');
  });
});
