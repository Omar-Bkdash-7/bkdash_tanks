import type {
  PriceListCreateMessage,
  PriceListCreateResponse,
  PriceListDetail,
  PriceListGetMessage,
  PriceListGetResponse,
  PriceListSnapshot,
  PriceListItemRemoveMessage,
  PriceListItemRemoveResponse,
  PriceListItemSnapshot,
  PriceListItemUpsertMessage,
  PriceListItemUpsertResponse,
  PriceListsListMessage,
  PriceListsListResponse,
  PriceListUpdateMessage,
  PriceListUpdateResponse,
} from '@bkdash/contracts';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit, sameDecimal } from '../audit/audit-trail.js';

/** What a price list needs to know about an item before pricing it. */
export interface ResolvedPriceItem {
  itemId: string;
  sku: string;
  name: string;
}

export type PriceItemOutcome =
  | { ok: true; item: ResolvedPriceItem }
  | { ok: false; reason: 'not_found' | 'archived' };

/**
 * Inventory's catalogue, asked over `inventory.items.resolve` (M2.2). The
 * caller never sends a SKU or a name: the snapshot on a price row is
 * inventory's, and the `inventory.item.changed` consumer keeps it current.
 */
export interface PriceItemsResolver {
  resolve(itemId: string): Promise<PriceItemOutcome>;
}

/**
 * Price lists of docs/design/08-sales.md: one price per (item, currency,
 * quantity tier) on a list, and at most one list is the default.
 *
 * Decisions worth naming:
 *
 * - making a list the default clears the previous default **in the same
 *   transaction**, so the partial index `price_lists_one_default` never turns a
 *   legitimate "this is now the default" request into a P2002;
 * - the SKU and name of every priced item come from inventory, not from the
 *   request;
 * - a price change is written to `audit_trail` with its old value; an upsert
 *   that changes nothing writes no audit row.
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

const WITH_ITEMS = {
  items: {
    orderBy: [
      { itemSku: 'asc' },
      { currency: 'asc' },
      { minQty: 'asc' },
    ],
  },
} satisfies Prisma.PriceListInclude;

type PriceListRow = Prisma.PriceListGetPayload<{ include: typeof WITH_ITEMS }>;

function toSnapshot(row: PriceListRow): PriceListSnapshot {
  return {
    priceListId: row.id,
    code: row.code,
    name: row.name,
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

function toItemSnapshot(
  row: PriceListRow['items'][number],
): PriceListItemSnapshot {
  return {
    itemId: row.itemId,
    itemSku: row.itemSku,
    itemName: row.itemName,
    currency: row.currency,
    minQty: row.minQty.toString(),
    unitPrice: row.unitPrice.toString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toDetail(row: PriceListRow): PriceListDetail {
  return { ...toSnapshot(row), items: row.items.map(toItemSnapshot) };
}

/** `1` and `1.000` are the same tier (dec(18,3)). */
function tierKey(itemId: string, currency: string, minQty: string): string {
  return `${itemId}|${currency}|${new Decimal(minQty).toString()}`;
}

export class PriceListService {
  private readonly prisma: PrismaService;
  private readonly items: PriceItemsResolver;

  constructor(options: {
    prisma: PrismaService;
    items: PriceItemsResolver;
  }) {
    this.prisma = options.prisma;
    this.items = options.items;
  }

  /** Resolves every distinct item once, or names the first that failed. */
  private async resolveItems(
    itemIds: readonly string[],
  ): Promise<
    { ok: true; byId: Map<string, ResolvedPriceItem> } | { ok: false; reason: 'unknown_item' | 'archived_item' }
  > {
    const byId = new Map<string, ResolvedPriceItem>();
    for (const itemId of new Set(itemIds)) {
      const outcome = await this.items.resolve(itemId);
      if (!outcome.ok) {
        return {
          ok: false,
          reason: outcome.reason === 'archived' ? 'archived_item' : 'unknown_item',
        };
      }
      byId.set(itemId, outcome.item);
    }
    return { ok: true, byId };
  }

  private detail(priceListId: string): Promise<PriceListRow | null> {
    return this.prisma.priceList.findUnique({
      where: { id: priceListId },
      include: WITH_ITEMS,
    });
  }

  async create(
    message: PriceListCreateMessage,
  ): Promise<PriceListCreateResponse> {
    const inputs = message.items ?? [];
    const resolved =
      inputs.length === 0
        ? { ok: true as const, byId: new Map<string, ResolvedPriceItem>() }
        : await this.resolveItems(inputs.map((item) => item.itemId));
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason };
    }

    const seen = new Set<string>();
    for (const item of inputs) {
      const key = tierKey(item.itemId, item.currency, item.minQty);
      if (seen.has(key)) {
        return { ok: false, reason: 'duplicate_item_tier' };
      }
      seen.add(key);
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (message.isDefault === true) {
          await tx.priceList.updateMany({
            where: { isDefault: true },
            data: { isDefault: false },
          });
        }
        const list = await tx.priceList.create({
          data: {
            code: message.code,
            name: message.name,
            ...(message.isDefault === undefined
              ? {}
              : { isDefault: message.isDefault }),
            ...(message.isActive === undefined
              ? {}
              : { isActive: message.isActive }),
            createdBy: message.actor.userId,
            ...(inputs.length === 0
              ? {}
              : {
                  items: {
                    create: inputs.map((item) => ({
                      itemId: item.itemId,
                      itemSku: resolved.byId.get(item.itemId)!.sku,
                      itemName: resolved.byId.get(item.itemId)!.name,
                      currency: item.currency,
                      minQty: item.minQty,
                      unitPrice: item.unitPrice,
                      updatedBy: message.actor.userId,
                    })),
                  },
                }),
          },
          include: WITH_ITEMS,
        });

        for (const item of list.items) {
          await recordAudit(tx, {
            entityType: 'PriceListItem',
            entityId: item.id,
            action: 'CREATE',
            changes: {
              itemId: [null, item.itemId],
              currency: [null, item.currency],
              minQty: [null, item.minQty.toString()],
              unitPrice: [null, item.unitPrice.toString()],
            },
            actorId: message.actor.userId,
          });
        }
        return list;
      });
      return { ok: true, priceList: toDetail(created) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async update(
    message: PriceListUpdateMessage,
  ): Promise<PriceListUpdateResponse> {
    const existing = await this.prisma.priceList.findUnique({
      where: { id: message.priceListId },
      select: { id: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    const data: Prisma.PriceListUpdateInput = {
      updatedBy: message.actor.userId,
    };
    for (const field of ['code', 'name', 'isDefault', 'isActive'] as const) {
      const value = message[field];
      if (value !== undefined) {
        (data as Record<string, unknown>)[field] = value;
      }
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        if (message.isDefault === true) {
          await tx.priceList.updateMany({
            where: { isDefault: true, NOT: { id: message.priceListId } },
            data: { isDefault: false },
          });
        }
        await tx.priceList.update({
          where: { id: message.priceListId },
          data,
        });
        const list = await tx.priceList.findUniqueOrThrow({
          where: { id: message.priceListId },
          include: WITH_ITEMS,
        });
        return list;
      });
      return { ok: true, priceList: toDetail(updated) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async get(message: PriceListGetMessage): Promise<PriceListGetResponse> {
    const list = await this.detail(message.priceListId);
    if (list === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, priceList: toDetail(list) };
  }

  async list(
    message: PriceListsListMessage,
  ): Promise<PriceListsListResponse> {
    const where: Prisma.PriceListWhereInput = {
      ...(message.includeInactive ? {} : { isActive: true }),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              { code: { contains: message.search, mode: 'insensitive' } },
              { name: { contains: message.search, mode: 'insensitive' } },
            ],
          }),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.priceList.findMany({
        where,
        orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
        take: message.limit,
        skip: message.offset,
        include: WITH_ITEMS,
      }),
      this.prisma.priceList.count({ where }),
    ]);

    return {
      ok: true,
      priceLists: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  async upsertItems(
    message: PriceListItemUpsertMessage,
  ): Promise<PriceListItemUpsertResponse> {
    const list = await this.prisma.priceList.findUnique({
      where: { id: message.priceListId },
      select: { id: true },
    });
    if (list === null) {
      return { ok: false, reason: 'not_found' };
    }

    const resolved = await this.resolveItems(
      message.items.map((item) => item.itemId),
    );
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason };
    }

    await this.prisma.$transaction(async (tx) => {
      for (const item of message.items) {
        const itemId = item.itemId;
        const currency = item.currency;
        const minQty = new Decimal(item.minQty).toString();
        const where = {
          priceListId_itemId_currency_minQty: {
            priceListId: message.priceListId,
            itemId,
            currency,
            minQty,
          },
        };
        const existing = await tx.priceListItem.findUnique({ where });
        const item_ = resolved.byId.get(itemId)!;
        const row = await tx.priceListItem.upsert({
          where,
          create: {
            priceListId: message.priceListId,
            itemId,
            itemSku: item_.sku,
            itemName: item_.name,
            currency,
            minQty,
            unitPrice: item.unitPrice,
            updatedBy: message.actor.userId,
          },
          update: {
            // A rename in inventory between the two writes must not leave the
            // snapshot stale: the price edit refreshes it too.
            itemSku: item_.sku,
            itemName: item_.name,
            unitPrice: item.unitPrice,
            updatedBy: message.actor.userId,
          },
        });

        if (existing === null) {
          await recordAudit(tx, {
            entityType: 'PriceListItem',
            entityId: row.id,
            action: 'CREATE',
            changes: {
              itemId: [null, itemId],
              currency: [null, currency],
              minQty: [null, minQty],
              unitPrice: [null, item.unitPrice],
            },
            actorId: message.actor.userId,
          });
        } else if (!sameDecimal(existing.unitPrice.toString(), item.unitPrice)) {
          await recordAudit(tx, {
            entityType: 'PriceListItem',
            entityId: row.id,
            action: 'UPDATE',
            changes: {
              unitPrice: [existing.unitPrice.toString(), row.unitPrice.toString()],
            },
            actorId: message.actor.userId,
          });
        }
      }
    });

    const updated = await this.detail(message.priceListId);
    if (updated === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, priceList: toDetail(updated) };
  }

  async removeItem(
    message: PriceListItemRemoveMessage,
  ): Promise<PriceListItemRemoveResponse> {
    const list = await this.prisma.priceList.findUnique({
      where: { id: message.priceListId },
      select: { id: true },
    });
    if (list === null) {
      return { ok: false, reason: 'not_found' };
    }

    const minQty = new Decimal(message.minQty).toString();
    const where = {
      priceListId_itemId_currency_minQty: {
        priceListId: message.priceListId,
        itemId: message.itemId,
        currency: message.currency,
        minQty,
      },
    };
    const existing = await this.prisma.priceListItem.findUnique({ where });
    if (existing === null) {
      return { ok: false, reason: 'item_not_found' };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.priceListItem.delete({ where });
      await recordAudit(tx, {
        entityType: 'PriceListItem',
        entityId: existing.id,
        action: 'DELETE',
        changes: {
          itemId: [existing.itemId, null],
          currency: [existing.currency, null],
          minQty: [existing.minQty.toString(), null],
          unitPrice: [existing.unitPrice.toString(), null],
        },
        actorId: message.actor.userId,
      });
    });

    const updated = await this.detail(message.priceListId);
    if (updated === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, priceList: toDetail(updated) };
  }
}
