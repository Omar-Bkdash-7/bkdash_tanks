import {
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  INVENTORY_MOVEMENTS_REJECTED_EVENT,
  INVENTORY_RESERVATION_APPLIED_EVENT,
  INVENTORY_RESERVATION_REJECTED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  SALES_ORDER_CANCELLED_EVENT,
  SALES_ORDER_CONFIRMED_EVENT,
  makeEventEnvelope,
  salesInvoiceSubmittedDataSchema,
  salesOrderCancelledDataSchema,
  salesOrderConfirmedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { OutboxService, RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  InvoiceIssueService,
  SALE_SOURCE_TYPE,
} from '../stock/invoice-issue.service.js';
import { ReservationsService } from '../stock/reservations.service.js';

/**
 * The queue pair of the sales side (12-events `<consumer>.<producer>`).
 * `inventory.procurement` and `inventory.production` already exist; sales gets
 * its own queue so a backlog of one producer never delays another.
 */
export const INVENTORY_SALES_QUEUE = 'inventory.sales';
export const INVENTORY_SALES_DLQ = 'inventory.sales.dlq';

/**
 * The consumer of every sales event that touches stock — M4.5's orders and
 * M4.7.1's invoices, on the one `inventory.sales` queue (12-events.md gives a
 * queue per (consumer, producer) pair, so both families must share a consumer:
 * two competing consumers on one queue would each drop the other's patterns).
 *
 * - `sales.order.confirmed.v1` → an all-or-nothing hold on `available =
 *   on_hand - reserved`, then `inventory.reservation-applied.v1`, or
 *   `inventory.reservation-rejected.v1` with a reason per short item;
 * - `sales.order.cancelled.v1` → the remaining hold is released and the
 *   reservation rows complete;
 * - `sales.invoice.submitted.v1` → the sale is issued (M4.7.1): the order's
 *   hold is consumed, `SALE` movements are written at the current average,
 *   then `inventory.movements-applied.v1` with the costs, or
 *   `inventory.movements-rejected.v1` with the short items.
 *
 * A shortage is a BUSINESS answer, not a failure: the message is acked with
 * the rejection event written, because retrying the same event would find the
 * same balance. `processed_messages` makes a redelivery a no-op; the
 * reservation key (`SALES_ORDER:{orderId}:{lineId}:1`) and the movement key
 * (`SALES_INVOICE:{invoiceId}:{lineId}:1`) make a NEW event id carrying the
 * same document a no-op too.
 */
export class SalesConsumer extends IdempotentConsumer {
  private readonly reservations: ReservationsService;
  private readonly invoices: InvoiceIssueService;
  private readonly outbox: OutboxService;

  constructor(
    channel: import('amqplib').Channel,
    options: {
      client: PrismaService;
      outbox: OutboxService;
      reservations?: ReservationsService;
      invoices?: InvoiceIssueService;
    },
  ) {
    super(channel, INVENTORY_SALES_QUEUE, INVENTORY_SALES_DLQ, {
      consumerName: 'inventory-sales-order',
      client: options.client,
    });
    this.reservations = options.reservations ?? new ReservationsService();
    this.invoices = options.invoices ?? new InvoiceIssueService();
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
    if (envelope.type === SALES_INVOICE_SUBMITTED_EVENT) {
      await this.applyInvoice(client, envelope);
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

  /**
   * The invoice half (M4.7.1). A republished event — a new id, the same
   * invoice — answers `movements-applied` again from the ledger's costs, so
   * M4.7.2's monitor can unstick an invoice whose reply was lost, while the
   * goods are still only taken once.
   */
  private async applyInvoice(
    tx: Prisma.TransactionClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const data = salesInvoiceSubmittedDataSchema.parse(envelope.data);
    const result = await this.invoices.issue(tx, {
      invoiceId: data.invoiceId,
      orderId: data.orderId,
      businessDate: data.businessDate,
      lines: data.lines,
      createdBy: envelope.actor.userId ?? null,
    });

    if (!result.ok) {
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: INVENTORY_MOVEMENTS_REJECTED_EVENT,
          version: 1,
          producer: 'inventory',
          occurredAt: new Date().toISOString(),
          correlationId: envelope.correlationId,
          causationId: envelope.id,
          actor: {},
          data: {
            sourceType: SALE_SOURCE_TYPE,
            sourceId: data.invoiceId,
            reasons: result.reasons,
          },
        }),
        { aggregateType: 'StockMovement', aggregateId: data.invoiceId },
      );
      return;
    }

    const total = result.lines.reduce(
      (sum, line) => sum.plus(decimalOf(line.valueBase)),
      new Decimal(0),
    );
    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: INVENTORY_MOVEMENTS_APPLIED_EVENT,
        version: 1,
        producer: 'inventory',
        occurredAt: new Date().toISOString(),
        correlationId: envelope.correlationId,
        causationId: envelope.id,
        actor: {},
        data: {
          sourceType: SALE_SOURCE_TYPE,
          sourceId: data.invoiceId,
          lines: result.lines,
          totalValueBase: total.toString(),
        },
      }),
      { aggregateType: 'StockMovement', aggregateId: data.invoiceId },
    );
  }

  /** The patterns this queue is bound to (the runner sets the topology). */
  static readonly patterns = [
    SALES_ORDER_CONFIRMED_EVENT,
    SALES_ORDER_CANCELLED_EVENT,
    SALES_INVOICE_SUBMITTED_EVENT,
  ] as const;
}
