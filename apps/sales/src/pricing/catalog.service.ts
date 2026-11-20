import type {
  CatalogItem,
  CatalogItemsMessage,
  CatalogItemsResponse,
} from '@bkdash/contracts';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The customer's catalog (M4.11): the SKUs of their price list, with every
 * tier of every SKU.
 *
 * - The list is the customer's own, or the default one when it has none — the
 *   same rule the order and invoice pricing use (08-sales.md rule 1), so the
 *   catalog cannot advertise a price the order would refuse;
 * - an item appears ONCE, with its tiers, because the app picks the tier from
 *   the quantity the customer chooses; `unitPrice` is the lowest tier (one
 *   unit);
 * - availability is NOT here. Stock lives in inventory (05-inventory.md), and
 *   the gateway joins the two answers when it serves `/v1/me/catalog`
 *   (ADR-057). A balance copied into sales would be a second ledger wearing a
 *   catalog's name;
 * - the rows are bounded (5000) before grouping: a price list is master data,
 *   not a stream, and the bound turns a pathological list into a slow answer
 *   instead of an unbounded read.
 */
export class CatalogService {
  private readonly prisma: PrismaService;

  constructor(options: { prisma: PrismaService }) {
    this.prisma = options.prisma;
  }

  async items(message: CatalogItemsMessage): Promise<CatalogItemsResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
      select: { id: true, priceListId: true },
    });
    if (customer === null) {
      return { ok: false, reason: 'customer_not_found' };
    }

    const own =
      customer.priceListId === null
        ? null
        : await this.prisma.priceList.findFirst({
            where: { id: customer.priceListId, isActive: true },
            select: { id: true, code: true },
          });
    const list =
      own ??
      (await this.prisma.priceList.findFirst({
        where: { isDefault: true, isActive: true },
        select: { id: true, code: true },
      }));
    if (list === null) {
      return { ok: false, reason: 'no_price_list' };
    }

    const rows = await this.prisma.priceListItem.findMany({
      where: {
        priceListId: list.id,
        ...(message.currency === undefined
          ? {}
          : { currency: message.currency }),
        ...(message.search === undefined
          ? {}
          : {
              OR: [
                {
                  itemSku: { contains: message.search, mode: 'insensitive' },
                },
                {
                  itemName: { contains: message.search, mode: 'insensitive' },
                },
              ],
            }),
      },
      // Grouped by item in the loop below, so the order has to put an item's
      // tiers together — and ascending, so the first one seen is its floor.
      orderBy: [
        { itemName: 'asc' },
        { itemSku: 'asc' },
        { currency: 'asc' },
        { minQty: 'asc' },
      ],
      take: 5_000,
    });

    const byItem = new Map<string, CatalogItem>();
    for (const row of rows) {
      const key = `${row.itemId}:${row.currency}`;
      const tier = {
        minQty: row.minQty.toString(),
        unitPrice: row.unitPrice.toString(),
      };
      const existing = byItem.get(key);
      if (existing === undefined) {
        byItem.set(key, {
          itemId: row.itemId,
          itemSku: row.itemSku,
          itemName: row.itemName,
          currency: row.currency,
          unitPrice: tier.unitPrice,
          tiers: [tier],
        });
      } else {
        existing.tiers.push(tier);
      }
    }

    const items = [...byItem.values()];
    return {
      ok: true,
      customerId: customer.id,
      priceListId: list.id,
      priceListCode: list.code,
      items: items.slice(message.offset, message.offset + message.limit),
      total: items.length,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
