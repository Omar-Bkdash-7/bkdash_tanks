import { INVENTORY_ITEMS_RESOLVE_RPC, type ItemResolveResponse } from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';
import type { ItemsResolver, ResolvedItem } from './purchase-invoices.service.js';

/**
 * `inventory.items.resolve` as the invoice service needs it (12-events.md):
 * the catalogue snapshot (SKU, name, unit) stored on the line at entry time,
 * so a later rename never rewrites a confirmed document.
 *
 * Synchronous by design: a draft needs the snapshot before it can exist, and
 * the design lists this call as the one procurement makes to inventory.
 * `null` means inventory says the item does not exist or is archived — both
 * are `unknown_item` for the caller.
 */
export class InventoryItemsResolver implements ItemsResolver {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async resolve(itemId: string): Promise<ResolvedItem | null> {
    const response = await this.client.request<ItemResolveResponse>(
      '',
      INVENTORY_ITEMS_RESOLVE_RPC,
      { itemId },
    );
    if (!response.ok) {
      return null;
    }
    return {
      itemId: response.item.itemId,
      sku: response.item.sku,
      name: response.item.name,
      unitCode: response.item.unitCode,
    };
  }
}
