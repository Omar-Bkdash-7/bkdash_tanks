import {
  INVENTORY_ITEM_CHANGED_EVENT,
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  inventoryItemChangedDataSchema,
  inventoryReservationAppliedDataSchema,
  inventoryReservationRejectedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import type { Channel } from 'amqplib';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair sales reads inventory's events from (M4.2, M4.5). */
export const SALES_INVENTORY_QUEUE = 'sales.inventory';
export const SALES_INVENTORY_DLQ = 'sales.inventory.dlq';

/**
 * Everything sales learns from inventory, on the single
 * `sales.inventory` queue (12-events.md: one queue per consumer/producer pair,
 * so the two kinds of event share one consumer and one dedupe table):
 *
 * - `inventory.item.changed` keeps the SKU and the name on every price row
 *   current (M4.2). The rows are found by `item_id`, so one rename updates the
 *   item in **every** price list that prices it. The price itself is never
 *   touched: this is a display snapshot, and a rename is not a price decision.
 * - `inventory.reservation-applied` / `-rejected` (M4.5) move the order's
 *   `reservationStatus` from PENDING to APPLIED or FAILED. Only a CONFIRMED
 *   order is updated: an answer that arrives after the order was cancelled
 *   must not rewrite a document that no longer holds stock.
 *
 * `processed_messages` deduplicates a redelivery, and every UPDATE is
 * idempotent on its own, so a repeated event changes nothing.
 */
export class InventoryEventsConsumer extends IdempotentConsumer {
  constructor(channel: Channel, options: { client: PrismaService }) {
    super(channel, SALES_INVENTORY_QUEUE, SALES_INVENTORY_DLQ, {
      consumerName: 'sales-inventory-events',
      client: options.client,
    });
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    if (envelope.type === INVENTORY_ITEM_CHANGED_EVENT) {
      const data = inventoryItemChangedDataSchema.parse(envelope.data);
      await tx.$executeRawUnsafe(
        `UPDATE price_list_items
            SET item_sku = $2, item_name = $3, updated_at = now()
          WHERE item_id = $1::uuid`,
        data.itemId,
        data.sku,
        data.name,
      );
      return;
    }

    if (envelope.type === INVENTORY_RESERVATION_APPLIED_EVENT) {
      const data = inventoryReservationAppliedDataSchema.parse(envelope.data);
      await this.setReservationStatus(tx, data.orderId, 'APPLIED');
      return;
    }

    if (envelope.type === INVENTORY_RESERVATION_REJECTED_EVENT) {
      const data = inventoryReservationRejectedDataSchema.parse(envelope.data);
      await this.setReservationStatus(tx, data.orderId, 'FAILED');
      return;
    }
  }

  /**
   * `stock was held` / `stock was refused` on a confirmed order. A rejected
   * hold leaves the order CONFIRMED on purpose: 08-sales.md gives the staff a
   * retry screen driven by this status, and the order itself was priced and
   * accepted — only its stock is missing.
   */
  private async setReservationStatus(
    tx: RawSqlClient,
    orderId: string,
    status: 'APPLIED' | 'FAILED',
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `UPDATE sales_orders
          SET reservation_status = $2::"SyncStatus", updated_at = now()
        WHERE id = $1::uuid
          AND status = 'CONFIRMED'`,
      orderId,
      status,
    );
  }

  static readonly patterns = [
    INVENTORY_ITEM_CHANGED_EVENT,
    INVENTORY_RESERVATION_APPLIED_EVENT,
    INVENTORY_RESERVATION_REJECTED_EVENT,
  ] as const;
}
