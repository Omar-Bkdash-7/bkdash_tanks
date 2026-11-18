import {
  INVENTORY_ITEM_CHANGED_EVENT,
  inventoryItemChangedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import type { Channel } from 'amqplib';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair sales reads inventory's catalogue changes from (M4.2). */
export const SALES_INVENTORY_QUEUE = 'sales.inventory';
export const SALES_INVENTORY_DLQ = 'sales.inventory.dlq';

/**
 * Keeps the SKU and the name on every price row current (08-sales.md
 * `price_list_items`: "Snapshot refreshed by the `inventory.item.changed`
 * consumer"). The rows are found by `item_id`, so one rename updates the item
 * in **every** price list that prices it, at every tier and in every currency.
 *
 * The price itself is never touched: this is a display snapshot, and a rename
 * is not a price decision — that is what the audit trail of a price edit is
 * for. ARCHIVED items keep their prices (restoring the item must not lose
 * them); the sale path refuses an archived item when it asks inventory.
 *
 * `processed_messages` deduplicates a redelivery, and the UPDATE is idempotent
 * on its own, so a repeated event changes nothing.
 */
export class ItemChangedConsumer extends IdempotentConsumer {
  constructor(channel: Channel, options: { client: PrismaService }) {
    super(channel, SALES_INVENTORY_QUEUE, SALES_INVENTORY_DLQ, {
      consumerName: 'sales-item-changed',
      client: options.client,
    });
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    if (envelope.type !== INVENTORY_ITEM_CHANGED_EVENT) {
      return;
    }
    const data = inventoryItemChangedDataSchema.parse(envelope.data);
    await tx.$executeRawUnsafe(
      `UPDATE price_list_items
          SET item_sku = $2, item_name = $3, updated_at = now()
        WHERE item_id = $1::uuid`,
      data.itemId,
      data.sku,
      data.name,
    );
  }

  static readonly patterns = [INVENTORY_ITEM_CHANGED_EVENT] as const;
}
