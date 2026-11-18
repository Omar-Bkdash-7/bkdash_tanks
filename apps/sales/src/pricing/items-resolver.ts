import {
  INVENTORY_ITEMS_RESOLVE_RPC,
  type ItemResolveResponse,
} from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';
import type {
  PriceItemOutcome,
  PriceItemsResolver,
} from './price-lists.service.js';

/**
 * `inventory.items.resolve` as pricing needs it: the SKU and the name stored
 * on a price row at entry time. `archived` stays distinct from `not_found` —
 * an archived item can be restored, a missing one has to be replaced.
 */
export class InventoryPriceItemsResolver implements PriceItemsResolver {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async resolve(itemId: string): Promise<PriceItemOutcome> {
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
      },
    };
  }
}
