import {
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  SALES_ORDER_CANCELLED_EVENT,
  SALES_ORDER_CONFIRMED_EVENT,
  makeEventEnvelope,
  salesOrderCancelledDataSchema,
  salesOrderConfirmedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { OutboxService, RawSqlClient } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ReservationsService } from '../stock/reservations.service.js';

/**
 * The queue pair of the sales side (12-events `<consumer>.<producer>`).
 * `inventory.procurement` and `inventory.production` already exist; orders get
 * their own queue so a backlog of one producer never delays another.
 */
export const INVENTORY_SALES_QUEUE = 'inventory.sales';
export const INVENTORY_SALES_DLQ = 'inventory.sales.dlq';

/**
 * The sales-order consumer of docs/tasks/m4.md M4.5 and flow 3 of
 * 13-flows.md:
 *
 * - `sales.order.confirmed.v1` → an all-or-nothing hold on `available =
 *   on_hand - reserved`, then `inventory.reservation-applied.v1`, or
 *   `inventory.reservation-rejected.v1` with a reason per short item;
 * - `sales.order.cancelled.v1` → the remaining hold is released and the
 *   reservation rows complete.
 *
 * A short order is a BUSINESS answer, not a failure: the message is acked with
 * the rejection event written, because retrying the same event would find the
 * same balance. `processed_messages` makes a redelivery a no-op, and the
 * reservation key (`SALES_ORDER:{orderId}:{lineId}:1`) makes a NEW event id
 * carrying the same order a no-op too.
 */
export class SalesOrderConsumer extends IdempotentConsumer {
  private readonly reservations: ReservationsService;
  private readonly outbox: OutboxService;

  constructor(
    channel: import('amqplib').Channel,
    options: {
      client: PrismaService;
      outbox: OutboxService;
      reservations?: ReservationsService;
    },
  ) {
    super(channel, INVENTORY_SALES_QUEUE, INVENTORY_SALES_DLQ, {
      consumerName: 'inventory-sales-order',
      client: options.client,
    });
    this.reservations = options.reservations ?? new ReservationsService();
    this.outbox = options.outbox;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === SALES_ORDER_CONFIRMED_EVENT) {
      await this.applyConfirmed(client, envelope);
      return;
    }
    if (envelope.type === SALES_ORDER_CANCELLED_EVENT) {
      const data = salesOrderCancelledDataSchema.parse(envelope.data);
      await this.reservations.release(client, data.orderId);
      return;
    }
  }

  private async applyConfirmed(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesOrderConfirmedDataSchema.parse(envelope.data);
    const result = await this.reservations.reserve(tx, data.orderId, data.lines);

    if (result.shortages.length > 0) {
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: INVENTORY_RESERVATION_REJECTED_EVENT,
          version: 1,
          producer: 'inventory',
          occurredAt: new Date().toISOString(),
          correlationId: envelope.correlationId,
          causationId: envelope.id,
          actor: {},
          data: {
            orderId: data.orderId,
            reasons: result.shortages,
          },
        }),
        { aggregateType: 'StockReservation', aggregateId: data.orderId },
      );
      return;
    }

    if (result.applied.length === 0) {
      // Every line was already held (a retry under a new event id): nothing
      // changed, so there is nothing to answer.
      return;
    }

    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_RESERVATION_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          orderId: data.orderId,
          lines: result.applied,
        },
      }),
      { aggregateType: 'StockReservation', aggregateId: data.orderId },
    );
  }

  /** The patterns this queue is bound to (the runner sets the topology). */
  static readonly patterns = [
    SALES_ORDER_CONFIRMED_EVENT,
    SALES_ORDER_CANCELLED_EVENT,
  ] as const;
}
