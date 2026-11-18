import { Decimal } from 'decimal.js';

/**
 * Price resolution of docs/design/08-sales.md (`price_list_items`): the price
 * of a line is the **highest `minQty` not above the quantity**, per (item,
 * currency). A quantity below the first tier therefore gets no price rather
 * than the first tier's — the caller decides whether to refuse the line or
 * override it with `sales:override-price` (M4.4).
 *
 * Pure and decimal-exact: quantities are dec(18,3) and prices dec(18,6), so
 * `Decimal` arithmetic avoids the float comparison that would make 0.1 + 0.2
 * miss a tier boundary. The service passes the tiers it read; the function
 * never queries.
 */

/** One `price_list_items` row as resolution sees it. */
export interface PriceTier {
  itemId: string;
  currency: string;
  /** The tier's floor, dec(18,3) as a string. */
  minQty: string;
  /** dec(18,6) as a string. */
  unitPrice: string;
}

export interface PriceQuery {
  itemId: string;
  currency: string;
  quantity: string;
}

export interface ResolvedPrice {
  minQty: string;
  unitPrice: string;
}

/**
 * The highest tier at or below `quantity`, or `null` when the item has no
 * price in that currency (or none that the quantity reaches).
 */
export function resolvePrice(
  tiers: readonly PriceTier[],
  query: PriceQuery,
): ResolvedPrice | null {
  const quantity = new Decimal(query.quantity);

  let bestTier: PriceTier | null = null;
  let bestMinQty: Decimal | null = null;
  for (const tier of tiers) {
    if (tier.itemId !== query.itemId || tier.currency !== query.currency) {
      continue;
    }
    const minQty = new Decimal(tier.minQty);
    if (minQty.greaterThan(quantity)) {
      continue;
    }
    if (bestMinQty === null || minQty.greaterThan(bestMinQty)) {
      bestTier = tier;
      bestMinQty = minQty;
    }
  }

  return bestTier === null
    ? null
    : { minQty: bestTier.minQty, unitPrice: bestTier.unitPrice };
}
