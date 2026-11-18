import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  PriceListService,
  type PriceItemsResolver,
} from '../src/pricing/price-lists.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const TANK_1000 = '0190f0aa-0000-7000-8000-0000000000c1';
const TANK_2000 = '0190f0aa-0000-7000-8000-0000000000c2';
const ARCHIVED = '0190f0aa-0000-7000-8000-0000000000c3';
const UNKNOWN = '0190f0aa-0000-7000-8000-00000000dead';

const CATALOGUE: Record<string, { sku: string; name: string }> = {
  [TANK_1000]: { sku: 'TANK-1000', name: 'Tank 1000 L' },
  [TANK_2000]: { sku: 'TANK-2000', name: 'Tank 2000 L' },
  [ARCHIVED]: { sku: 'TANK-RET', name: 'Retired tank' },
};

const items: PriceItemsResolver = {
  async resolve(itemId: string) {
    const item = CATALOGUE[itemId];
    if (item === undefined) {
      return { ok: false as const, reason: 'not_found' as const };
    }
    if (itemId === ARCHIVED) {
      return { ok: false as const, reason: 'archived' as const };
    }
    return { ok: true as const, item: { itemId, ...item } };
  },
};

/**
 * M4.2 verification of docs/tasks/m4.md: price lists with one price per
 * (item, currency, quantity tier), one default at a time, the inventory
 * snapshot on every row, and the audit trail of a price edit.
 */
describe('sales price lists (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let priceLists: PriceListService;
  let postgres: StartedPostgres;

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
    priceLists = new PriceListService({ prisma, items });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  const priceAudits = (itemId: string) =>
    prisma.auditTrail.findMany({
      where: { entityType: 'PriceListItem' },
      orderBy: { createdAt: 'asc' },
    }).then((rows) =>
      rows.filter(
        (row) =>
          (row.changes as unknown as { itemId?: [string | null, string | null] })
            .itemId?.[1] === itemId ||
          (row.changes as unknown as { itemId?: [string | null, string | null] })
            .itemId?.[0] === itemId,
      ),
    );

  it('creates a list with tiers, storing inventory SKU and name on each row', async () => {
    const created = await priceLists.create({
      actor: ACTOR,
      code: 'WHOLESALE',
      name: 'Wholesale',
      items: [
        { itemId: TANK_1000, currency: 'USD', minQty: '1', unitPrice: '100' },
        { itemId: TANK_1000, currency: 'USD', minQty: '10', unitPrice: '95.5' },
        { itemId: TANK_1000, currency: 'SYP', minQty: '1', unitPrice: '900000' },
        { itemId: TANK_2000, currency: 'USD', minQty: '1', unitPrice: '200' },
      ],
    });
    if (!created.ok) throw new Error(`create failed: ${created.reason}`);

    expect(created.priceList.items).toHaveLength(4);
    expect(
      created.priceList.items.map((item) => [
        item.itemSku,
        item.currency,
        item.minQty,
      ]),
    ).toEqual([
      ['TANK-1000', 'SYP', '1'],
      ['TANK-1000', 'USD', '1'],
      ['TANK-1000', 'USD', '10'],
      ['TANK-2000', 'USD', '1'],
    ]);
    expect(
      created.priceList.items.find(
        (item) => item.itemSku === 'TANK-1000' && item.minQty === '10',
      )?.unitPrice,
    ).toBe('95.5');

    expect(await priceAudits(TANK_1000)).toHaveLength(3);
  });

  it('refuses a duplicate tier in the payload and an item that is not in the catalogue', async () => {
    const duplicate = await priceLists.create({
      actor: ACTOR,
      code: 'TIER-DUP',
      name: 'Duplicate tiers',
      items: [
        { itemId: TANK_1000, currency: 'USD', minQty: '5', unitPrice: '10' },
        { itemId: TANK_1000, currency: 'USD', minQty: '5.000', unitPrice: '11' },
      ],
    });
    expect(duplicate).toEqual({ ok: false, reason: 'duplicate_item_tier' });

    const unknown = await priceLists.create({
      actor: ACTOR,
      code: 'GHOST',
      name: 'Ghost',
      items: [
        { itemId: UNKNOWN, currency: 'USD', minQty: '1', unitPrice: '10' },
      ],
    });
    expect(unknown).toEqual({ ok: false, reason: 'unknown_item' });

    const archived = await priceLists.create({
      actor: ACTOR,
      code: 'RETIRED',
      name: 'Retired',
      items: [
        { itemId: ARCHIVED, currency: 'USD', minQty: '1', unitPrice: '10' },
      ],
    });
    expect(archived).toEqual({ ok: false, reason: 'archived_item' });

    // Nothing was written by the refused creates.
    expect(await prisma.priceList.count({ where: { code: { in: ['TIER-DUP', 'GHOST', 'RETIRED'] } } })).toBe(0);
  });

  it('keeps exactly one default when the default moves', async () => {
    const retail = await priceLists.create({
      actor: ACTOR,
      code: 'RETAIL',
      name: 'Retail',
      isDefault: true,
    });
    if (!retail.ok) throw new Error('create failed');
    expect(retail.priceList.isDefault).toBe(true);

    // Creating another default clears the first in the same transaction, so
    // the partial unique index never turns this into a P2002.
    const special = await priceLists.create({
      actor: ACTOR,
      code: 'SPECIAL',
      name: 'Special',
      isDefault: true,
    });
    if (!special.ok) throw new Error(`create failed: ${special.reason}`);
    expect(special.priceList.isDefault).toBe(true);

    const defaults = await prisma.priceList.count({
      where: { isDefault: true },
    });
    expect(defaults).toBe(1);
    expect(
      (await prisma.priceList.findUniqueOrThrow({ where: { code: 'RETAIL' } }))
        .isDefault,
    ).toBe(false);

    // And moving it back through update works the same way.
    const back = await priceLists.update({
      actor: ACTOR,
      priceListId: retail.priceList.priceListId,
      isDefault: true,
    });
    expect(back.ok).toBe(true);
    expect(
      (await prisma.priceList.findUniqueOrThrow({ where: { code: 'SPECIAL' } }))
        .isDefault,
    ).toBe(false);
  });

  it('audits a price edit with its old value and not an unchanged upsert', async () => {
    const list = await prisma.priceList.findUniqueOrThrow({
      where: { code: 'WHOLESALE' },
    });
    const tier = await prisma.priceListItem.findUniqueOrThrow({
      where: {
        priceListId_itemId_currency_minQty: {
          priceListId: list.id,
          itemId: TANK_1000,
          currency: 'USD',
          minQty: '10',
        },
      },
    });
    // The row's own history: one CREATE from the list's creation above.
    const rowAudits = () =>
      prisma.auditTrail.findMany({
        where: { entityType: 'PriceListItem', entityId: tier.id },
        orderBy: { createdAt: 'asc' },
      });
    expect(await rowAudits()).toHaveLength(1);

    const edited = await priceLists.upsertItems({
      actor: ACTOR,
      priceListId: list.id,
      items: [
        { itemId: TANK_1000, currency: 'USD', minQty: '10', unitPrice: '92' },
      ],
    });
    if (!edited.ok) throw new Error(`upsert failed: ${edited.reason}`);
    expect(
      edited.priceList.items.find(
        (item) => item.itemId === TANK_1000 && item.minQty === '10',
      )?.unitPrice,
    ).toBe('92');

    const afterEdit = await rowAudits();
    expect(afterEdit).toHaveLength(2);
    expect(afterEdit.at(-1)?.action).toBe('UPDATE');
    expect(afterEdit.at(-1)?.changes).toMatchObject({
      unitPrice: ['95.5', '92'],
    });
    expect(afterEdit.at(-1)?.actorId).toBe(ACTOR.userId);

    const same = await priceLists.upsertItems({
      actor: ACTOR,
      priceListId: list.id,
      items: [
        { itemId: TANK_1000, currency: 'USD', minQty: '10', unitPrice: '92.000000' },
      ],
    });
    expect(same.ok).toBe(true);
    expect(await rowAudits()).toHaveLength(2);
  });

  it('removes one tier, audits the deletion and answers item_not_found the second time', async () => {
    const list = await prisma.priceList.findUniqueOrThrow({
      where: { code: 'WHOLESALE' },
    });

    const removed = await priceLists.removeItem({
      actor: ACTOR,
      priceListId: list.id,
      itemId: TANK_2000,
      currency: 'USD',
      minQty: '1',
    });
    if (!removed.ok) throw new Error(`remove failed: ${removed.reason}`);
    expect(
      removed.priceList.items.some((item) => item.itemId === TANK_2000),
    ).toBe(false);

    const deletions = await prisma.auditTrail.findMany({
      where: { entityType: 'PriceListItem', action: 'DELETE' },
    });
    expect(deletions).toHaveLength(1);
    expect(deletions[0].changes).toMatchObject({
      unitPrice: ['200', null],
    });

    const again = await priceLists.removeItem({
      actor: ACTOR,
      priceListId: list.id,
      itemId: TANK_2000,
      currency: 'USD',
      minQty: '1',
    });
    expect(again).toEqual({ ok: false, reason: 'item_not_found' });
  });

  it('gets a list with its tiers and lists only active lists by default', async () => {
    const retail = await prisma.priceList.findUniqueOrThrow({
      where: { code: 'RETAIL' },
    });
    await priceLists.update({
      actor: ACTOR,
      priceListId: retail.id,
      isActive: false,
    });

    const active = await priceLists.list({
      limit: 50,
      offset: 0,
      includeInactive: false,
    });
    expect(active.priceLists.map((row) => row.code)).not.toContain('RETAIL');

    const all = await priceLists.list({
      limit: 50,
      offset: 0,
      includeInactive: true,
    });
    expect(all.priceLists.map((row) => row.code)).toContain('RETAIL');

    const detail = await priceLists.get({ priceListId: retail.id });
    if (!detail.ok) throw new Error('get failed');
    expect(detail.priceList.items).toEqual([]);
    expect(detail.priceList.isActive).toBe(false);

    const missing = await priceLists.get({
      priceListId: '0190f0aa-0000-7000-8000-00000000dead',
    });
    expect(missing).toEqual({ ok: false, reason: 'not_found' });
  });
});
