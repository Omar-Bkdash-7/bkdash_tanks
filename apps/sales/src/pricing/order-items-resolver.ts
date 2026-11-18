import {
  INVENTORY_ITEMS_RESOLVE_RPC,
  type ItemResolveResponse,
} from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';

/** What an order line stores from inventory at entry time. */
export interface OrderItemSnapshot {
  itemId: string;
  sku: string;
  name: string;
  unitCode: string;
}

export type OrderItemOutcome =
  | { ok: true; item: OrderItemSnapshot }
  | { ok: false; reason: 'not_found' | 'archived' };

/** `inventory.items.resolve` as orders need it — with the unit code. */
export interface OrderItemsResolver {
  resolve(itemId: string): Promise<OrderItemOutcome>;
}

/**
 * The price-row resolver (`items-resolver.ts`) keeps only SKU and name; an
 * order line also prints the unit the customer ordered in, so it asks the
 * same RPC for one more field rather than widening the pricing contract.
 */
export class InventoryOrderItemsResolver implements OrderItemsResolver {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async resolve(itemId: string): Promise<OrderItemOutcome> {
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
