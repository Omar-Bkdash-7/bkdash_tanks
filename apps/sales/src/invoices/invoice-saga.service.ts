import {
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_INVOICE_SUBMITTED_EVENT,
  makeEventEnvelope,
  newEventId,
  type InventoryMovementsAppliedData,
  type InventoryMovementsRejectedData,
  type InvoiceMonitorMessage,
  type InvoiceMonitorResponse,
  type SalesInvoiceConfirmedData,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordStatus } from '../audit/status-history.js';
import { recomputeInvoicePaid } from '../payments/invoice-balance.js';
import { invoiceSubmittedData } from './invoice-event-data.js';

interface LockedInvoice {
  status: string;
  version: number;
}

/** Why a reply cannot be applied (kept for the status transition reason). */
function stockErrorMessage(data: InventoryMovementsRejectedData): string {
  return data.reasons
    .map(
      (reason) =>
        `${reason.itemId} requested ${reason.requested}, available ${reason.available}`,
    )
    .join('; ');
}

/**
 * The sales half of flow 1 of 13-flows.md (docs/tasks/m4.md M4.7.2):
 *
 * - **applied** — one transaction stores the costs inventory reported
 *   (`invoice_lines.unitCostBase`, `invoices.cogsBase`), moves the invoice
 *   `CONFIRMING → CONFIRMED`, appends the customer's `INVOICE` ledger entry
 *   and publishes `sales.invoice.confirmed.v1`. The ledger entry is the debt;
 *   its idempotency key (`SALES_INVOICE:{invoiceId}:INVOICE`) and the invoice
 *   status guard make a repeated reply a no-op;
 * - **rejected** — `CONFIRMING → REJECTED` with inventory's reasons in
 *   `stockError`, the invoicing progress it had advanced (`invoicedQty` and
 *   the order's status) rolled back, and the pending delivery cleared: no
 *   ledger entry and no confirmation event, so the invoice is not a debt;
 * - **monitor** — invoices left in `CONFIRMING` past the timeout are
 *   republished under a fresh event id and the same deterministic
 *   `idempotencyKey`, with a `status_history` row (`CONFIRMING →
 *   CONFIRMING`) that doubles as the throttle for the next run.
 *
 * Both replies lock the invoice row first (`FOR UPDATE`), the same first lock
 * as the confirmation's, so a reply, a confirmation and a second reply never
 * interleave: the loser reads CONFIRMED/REJECTED and returns.
 */
export class InvoiceSagaService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: PrismaService;
    outbox?: OutboxService;
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.outbox = deps.outbox ?? new OutboxService();
    this.now = deps.now ?? (() => new Date());
  }

  async applyApplied(
    tx: Prisma.TransactionClient,
    data: InventoryMovementsAppliedData,
    context: { causationId?: string; correlationId: string },
  ): Promise<void> {
    const invoice = await this.lockConfirming(tx, data.sourceId);
    if (invoice === null) {
      return; // Unknown, already answered, or not ours.
    }

    // The reply's values are signed (a sale takes stock out); the document
    // stores positive costs.
    const cogsOfLine = new Map<string, Decimal>();
    const costOfLine = new Map<string, string>();
    for (const line of data.lines) {
      cogsOfLine.set(
        line.lineId,
        (cogsOfLine.get(line.lineId) ?? decimalOf(0)).plus(
          decimalOf(line.valueBase).abs(),
        ),
      );
      costOfLine.set(line.lineId, line.unitCostBase);
    }

    let cogsBase = decimalOf(0);
    for (const [lineId, cogs] of cogsOfLine) {
      const updated = await tx.invoiceLine.updateMany({
        where: { id: lineId, invoiceId: invoice.id },
        data: { unitCostBase: costOfLine.get(lineId) ?? null },
      });
      if (updated.count > 0) {
        cogsBase = cogsBase.plus(cogs);
      }
    }

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: 'CONFIRMED',
        cogsBase: cogsBase.toDecimalPlaces(4).toString(),
        version: { increment: 1 },
      },
    });
    await recordStatus(tx, {
      entityType: 'Invoice',
      entityId: invoice.id,
      fromStatus: 'CONFIRMING',
      toStatus: 'CONFIRMED',
      actorId: null,
    });

    // The debt: positive = the customer owes us (08-sales.md, rule 7).
    await tx.customerLedgerEntry.create({
      data: {
        customerId: invoice.customerId,
        currency: invoice.currency,
        amount: invoice.total.toString(),
        fxRate: invoice.fxRate.toString(),
        baseAmount: invoice.totalBase.toString(),
        entryType: 'INVOICE',
        sourceType: 'SALES_INVOICE',
        sourceId: invoice.id,
        businessDate: invoice.invoiceDate,
        idempotencyKey: `SALES_INVOICE:${invoice.id}:INVOICE`,
      },
    });

    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: SALES_INVOICE_CONFIRMED_EVENT,
        version: 1,
        producer: 'sales',
        occurredAt: this.now().toISOString(),
        correlationId: context.correlationId,
        ...(context.causationId === undefined
          ? {}
          : { causationId: context.causationId }),
        actor: {},
        data: this.confirmedData(invoice, cogsBase),
      }),
      { aggregateType: 'Invoice', aggregateId: invoice.id },
    );
  }

  async applyRejected(
    tx: Prisma.TransactionClient,
    data: InventoryMovementsRejectedData,
  ): Promise<void> {
    const invoice = await this.lockConfirming(tx, data.sourceId);
    if (invoice === null) {
      return;
    }

    const stockError = stockErrorMessage(data);

    // A receipt may already have been allocated here: the counter sale of
    // 08-sales.md rule 2 pays an invoice that is still CONFIRMING (ADR-048).
    // No invoice means no debt, so the allocations are released and the money
    // stays where the ledger says it is — a credit balance of the customer,
    // because the PAYMENT entry exists and no INVOICE entry ever will.
    const released = await tx.paymentAllocation.updateMany({
      where: { invoiceId: invoice.id, voidedAt: null },
      data: { voidedAt: new Date() },
    });
    if (released.count > 0) {
      await recomputeInvoicePaid(tx, invoice.id, null);
    }

    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: 'REJECTED',
        stockError,
        // The goods never shipped; the delivery queue must not keep it.
        deliveryStatus: 'NOT_REQUIRED',
        version: { increment: 1 },
      },
    });
    await recordStatus(tx, {
      entityType: 'Invoice',
      entityId: invoice.id,
      fromStatus: 'CONFIRMING',
      toStatus: 'REJECTED',
      actorId: null,
      reason: stockError,
    });

    if (invoice.orderId !== null) {
      await this.rollBackOrder(tx, invoice.id, invoice.orderId);
    }
  }

  async monitor(message: InvoiceMonitorMessage): Promise<InvoiceMonitorResponse> {
    const cutoff = new Date(this.now().getTime() - message.olderThanMinutes * 60_000);
    return this.prisma.$transaction(async (tx) => {
      const stuck = await tx.$queryRawUnsafe<
        Array<{ id: string; invoice_no: string }>
      >(
        `SELECT i.id, i.invoice_no
           FROM invoices i
          WHERE i.status = 'CONFIRMING'
            AND COALESCE(
                  (SELECT MAX(sh.created_at)
                     FROM status_history sh
                    WHERE sh.entity_type = 'Invoice'
                      AND sh.entity_id = i.id
                      AND sh.from_status = 'CONFIRMING'
                      AND sh.to_status = 'CONFIRMING'),
                  i.confirmed_at,
                  i.updated_at
                ) < $1::timestamptz
          ORDER BY i.confirmed_at NULLS FIRST, i.id
          LIMIT $2`,
        cutoff.toISOString(),
        message.limit,
      );

      const republished: InvoiceMonitorResponse['republished'] = [];
      for (const row of stuck) {
        const invoice = await tx.invoice.findUnique({
          where: { id: row.id },
          include: { lines: { orderBy: { lineNo: 'asc' } } },
        });
        if (invoice === null || invoice.status !== 'CONFIRMING') {
          continue;
        }

        const id = newEventId();
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            id,
            type: SALES_INVOICE_SUBMITTED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: this.now().toISOString(),
            correlationId: newEventId(),
            actor: {},
            data: invoiceSubmittedData(invoice),
          }),
          { aggregateType: 'Invoice', aggregateId: invoice.id },
        );
        // Also the throttle: the next run measures from this row.
        await recordStatus(tx, {
          entityType: 'Invoice',
          entityId: invoice.id,
          fromStatus: 'CONFIRMING',
          toStatus: 'CONFIRMING',
          actorId: null,
          reason: `monitor: republished ${SALES_INVOICE_SUBMITTED_EVENT} (event ${id})`,
        });
        republished.push({ invoiceId: invoice.id, invoiceNo: invoice.invoiceNo });
      }

      return { ok: true as const, examined: stuck.length, republished };
    });
  }

  /**
   * Locks the invoice row and returns it only while it is still CONFIRMING: a
   * reply that arrives twice, or after the monitor's republish already ended
   * the saga, changes nothing.
   */
  private async lockConfirming(
    tx: Prisma.TransactionClient,
    invoiceId: string,
  ): Promise<{
    id: string;
    invoiceNo: string;
    orderId: string | null;
    customerId: string;
    currency: string;
    fxRate: Prisma.Decimal;
    invoiceDate: Date;
    total: Prisma.Decimal;
    totalBase: Prisma.Decimal;
    cogsBase: Prisma.Decimal | null;
    lines: Array<{
      id: string;
      orderLineId: string | null;
      itemId: string;
      quantity: Prisma.Decimal;
      unitCostBase: Prisma.Decimal | null;
      lineTotal: Prisma.Decimal;
    }>;
  } | null> {
    const locked = await tx.$queryRawUnsafe<LockedInvoice[]>(
      'SELECT status, version FROM invoices WHERE id = $1::uuid FOR UPDATE',
      invoiceId,
    );
    if (locked[0]?.status !== 'CONFIRMING') {
      return null;
    }
    return tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        lines: { orderBy: { lineNo: 'asc' } },
      },
    });
  }

  /** The body of `sales.invoice.confirmed.v1`, after the costs are stored. */
  /** The event's data (12-events.md's row for this event). */
  private confirmedData(
    invoice: {
      id: string;
      invoiceNo: string;
      orderId: string | null;
      customerId: string;
      currency: string;
      fxRate: Prisma.Decimal;
      invoiceDate: Date;
      total: Prisma.Decimal;
      totalBase: Prisma.Decimal;
    },
    cogsBase: Decimal,
  ): SalesInvoiceConfirmedData {
    return {
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      orderId: invoice.orderId,
      customerId: invoice.customerId,
      currency: invoice.currency,
      fxRate: invoice.fxRate.toString(),
      businessDate: invoice.invoiceDate.toISOString().slice(0, 10),
      total: invoice.total.toString(),
      totalBase: invoice.totalBase.toString(),
      cogsBase: cogsBase.toDecimalPlaces(4).toString(),
    };
  }

  /**
   * A rejected invoice invoiced nothing: take its quantities off
   * `sales_order_lines.invoiced_qty` and put the order back to the status its
   * remaining progress justifies. The order row and then its lines are locked
   * (ascending id), the order the confirmation takes them in.
   */
  private async rollBackOrder(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    orderId: string,
  ): Promise<void> {
    const orderRows = await tx.$queryRawUnsafe<Array<{ status: string }>>(
      'SELECT status FROM sales_orders WHERE id = $1::uuid FOR UPDATE',
      orderId,
    );
    const order = orderRows[0];
    if (order === undefined) {
      return;
    }

    const lines = await tx.invoiceLine.findMany({
      where: { invoiceId, orderLineId: { not: null } },
      select: { orderLineId: true, quantity: true },
      orderBy: { orderLineId: 'asc' },
    });
    for (const line of lines) {
      await tx.$executeRawUnsafe(
        `UPDATE sales_order_lines
            SET invoiced_qty = GREATEST(invoiced_qty - $2::numeric, 0)
          WHERE id = $1::uuid AND order_id = $3::uuid`,
        line.orderLineId,
        line.quantity.toString(),
        orderId,
      );
    }

    const [openRows] = await tx.$queryRawUnsafe<Array<{ open: number }>>(
      `SELECT COUNT(*)::int AS open FROM sales_order_lines
        WHERE order_id = $1::uuid AND invoiced_qty < quantity`,
      orderId,
    );
    const [invoicedRows] = await tx.$queryRawUnsafe<Array<{ invoiced: string }>>(
      `SELECT COALESCE(SUM(invoiced_qty), 0)::text AS invoiced
         FROM sales_order_lines WHERE order_id = $1::uuid`,
      orderId,
    );
    const invoiced = decimalOf(invoicedRows?.invoiced ?? '0');
    const nextStatus =
      (openRows?.open ?? 0) === 0
        ? 'INVOICED'
        : invoiced.isZero()
          ? 'CONFIRMED'
          : 'PARTIALLY_INVOICED';
    if (nextStatus === order.status) {
      return;
    }
    await tx.salesOrder.update({
      where: { id: orderId },
      data: { status: nextStatus, version: { increment: 1 } },
    });
    await recordStatus(tx, {
      entityType: 'SalesOrder',
      entityId: orderId,
      fromStatus: order.status,
      toStatus: nextStatus,
      actorId: null,
      reason: `invoice ${invoiceId} was rejected by inventory`,
    });
  }
}
