import {
  INVENTORY_ITEMS_RESOLVE_RPC,
  type ItemResolveResponse,
} from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';
import type { ItemsResolver, ResolveOutcome } from './bom.service.js';

/**
 * `inventory.items.resolve` as the recipe service needs it: the catalogue
 * snapshot (SKU, name, unit) stored on the line at entry time, and the
 * distinction between an item that never existed and one that was archived —
 * both are refusals, but only one of them tells the user to restore or
 * replace the material (the M2.3 `resolve` contract carries `archived` for
 * exactly this reason).
 */
export class InventoryItemsResolver implements ItemsResolver {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async resolve(itemId: string): Promise<ResolveOutcome> {
    const response = await this.client.request<ItemResolveResponse>(
      '',
      INVENTORY_ITEMS_RESOLVE_RPC,
      { itemId },
    );
    if (!response.ok) {
      return { ok: false, reason: response.reason };
    }
    return {
      ok: true,
      item: {
        itemId: response.item.itemId,
        sku: response.item.sku,
        name: response.item.name,
        unitCode: response.item.unitCode,
      },
    };
  }
}
