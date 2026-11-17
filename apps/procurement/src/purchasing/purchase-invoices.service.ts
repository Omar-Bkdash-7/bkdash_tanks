import {
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  makeEventEnvelope,
  newEventId,
  type PurchaseInvoiceCancelMessage,
  type PurchaseInvoiceCancelResponse,
  type PurchaseInvoiceConfirmMessage,
  type PurchaseInvoiceConfirmResponse,
  type PurchaseInvoiceCreateMessage,
  type PurchaseInvoiceCreateResponse,
  type PurchaseInvoiceGetMessage,
  type PurchaseInvoiceGetResponse,
  type PurchaseInvoiceLineInput,
  type PurchaseInvoiceRetryMessage,
  type PurchaseInvoiceRetryResponse,
  type PurchaseInvoiceSnapshot,
  type PurchaseInvoiceUpdateMessage,
  type PurchaseInvoiceUpdateResponse,
  type PurchaseInvoicesListMessage,
  type PurchaseInvoicesListResponse,
} from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
import {
  Money,
  Quantity,
  currencyOf,
  decimalOf,
  documentTotals,
  getMoneyConfiguration,
  lineTotal,
  toBase,
} from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The purchase-invoice lifecycle of docs/design/06-procurement.md and flow 2
 * of 13-flows.md (M2.7):
 *
 * - a DRAFT is built from inventory's item snapshots (`inventory.items.resolve`
 *   through the injected resolver) and priced with `libs/money`;
 * - confirming writes `CONFIRMED` + `inventoryStatus = PENDING`, the `INVOICE`
 *   supplier-ledger entry and `procurement.purchase-invoice.confirmed.v1` in
 *   ONE transaction, and does not wait for inventory;
 * - cancelling writes the reversing ledger entry, `CANCELLED` and
 *   `procurement.purchase-invoice.cancelled.v1` in one transaction, and is
 *   refused while active payments are allocated to the invoice (rule 2).
 *
 * Numbering is `PUR-YYYY-NNNNNN` from `document_sequences` inside the create
 * transaction, so a rollback leaves no gap (03-common-tables.md).
 */

/** What the service needs to know about an item (inventory's snapshot). */
export interface ResolvedItem {
  itemId: string;
  sku: string;
  name: string;
  unitCode: string;
}

/** `inventory.items.resolve`, injected so tests need no broker. */
export interface ItemsResolver {
  resolve(itemId: string): Promise<ResolvedItem | null>;
}

export interface PurchaseInvoicesServiceOptions {
  prisma: PrismaService;
  outbox: OutboxService;
  items: ItemsResolver;
}

export const INVOICE_INCLUDE = {
  lines: { orderBy: { lineNo: 'asc' } },
} satisfies Prisma.PurchaseInvoiceInclude;

type InvoiceWithLines = Prisma.PurchaseInvoiceGetPayload<{
  include: typeof INVOICE_INCLUDE;
}>;

type ComputedLine = {
  lineTotal: string;
  unitCostBase: string;
};

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

/**
 * lineTotal = quantity x unitPrice - discountAmount (document currency's
 * decimals); unitCostBase = (lineTotal / quantity) x fxRate at dec(18,6) —
 * the number inventory prices the PURCHASE movement at.
 */
function computeLine(
  line: PurchaseInvoiceLineInput,
  currency: string,
  fxRate: string,
): ComputedLine | null {
  const gross = lineTotal(
    new Quantity(line.quantity),
    new Money(line.unitPrice, currency),
  );
  const net = gross.subtract(new Money(line.discountAmount ?? '0', currency));
  if (net.amount.lt(0)) {
    return null; // a discount can never exceed the line
  }
  const unitCostBase = net.amount
    .dividedBy(decimalOf(line.quantity))
    .times(decimalOf(fxRate))
    .toDecimalPlaces(6)
    .toString();
  return { lineTotal: net.amount.toString(), unitCostBase };
}

/** Where a request's money must land (base or secondary only). */
function assertCurrency(currency: string): void {
  const config = getMoneyConfiguration();
  if (
    currency !== config.baseCurrency &&
    currency !== config.secondaryCurrency
  ) {
    throw new Error(`invalid_currency: ${currency}`);
  }
  currencyOf(currency);
}

function toSnapshot(row: InvoiceWithLines): PurchaseInvoiceSnapshot {
  return {
    invoiceId: row.id,
    docNo: row.docNo,
    supplierInvoiceNo: row.supplierInvoiceNo,
    supplierId: row.supplierId,
    status: row.status,
    inventoryStatus: row.inventoryStatus,
    inventoryError: row.inventoryError,
    invoiceDate: isoDate(row.invoiceDate),
    dueDate: row.dueDate === null ? null : isoDate(row.dueDate),
    currency: row.currency,
    fxRate: row.fxRate.toString(),
    subtotal: row.subtotal.toString(),
    taxAmount: row.taxAmount.toString(),
    total: row.total.toString(),
    totalBase: row.totalBase.toString(),
    paidAmount: row.paidAmount.toString(),
    paymentStatus: row.paymentStatus,
    note: row.note,
    version: row.version,
    confirmedAt: row.confirmedAt === null ? null : row.confirmedAt.toISOString(),
    cancelledAt: row.cancelledAt === null ? null : row.cancelledAt.toISOString(),
    cancelledBy: row.cancelledBy,
    cancelReason: row.cancelReason,
    lines: row.lines.map((line) => ({
      lineId: line.id,
      lineNo: line.lineNo,
      itemId: line.itemId,
      itemSku: line.itemSku,
      itemName: line.itemName,
      unitCode: line.unitCode,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toString(),
      discountAmount: line.discountAmount.toString(),
      lineTotal: line.lineTotal.toString(),
      unitCostBase: line.unitCostBase.toString(),
    })),
  };
}

export class PurchaseInvoicesService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly items: ItemsResolver;

  constructor(options: PurchaseInvoicesServiceOptions) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.items = options.items;
  }

  async create(
    message: PurchaseInvoiceCreateMessage,
  ): Promise<PurchaseInvoiceCreateResponse> {
    try {
      assertCurrency(message.currency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }

    const supplier = await this.prisma.supplier.findUnique({
      where: { id: message.supplierId },
      select: { id: true },
    });
    if (supplier === null) {
      return { ok: false, reason: 'supplier_not_found' };
    }

    const resolved = await this.resolveItems(message.lines);
    if (resolved.ok === false) {
      return { ok: false, reason: 'unknown_item', itemIds: resolved.missing };
    }

    const computed = message.lines.map((line) =>
      computeLine(line, message.currency, message.fxRate),
    );
    if (computed.some((line) => line === null)) {
      return { ok: false, reason: 'invalid_line' };
    }
    const lines = computed as ComputedLine[];

    const baseCurrency = getMoneyConfiguration().baseCurrency;
    const total = documentTotals(
      message.currency,
      lines.map((line) => new Money(line.lineTotal, message.currency)),
      0,
      0,
      message.taxAmount ?? '0',
    );
    const subtotal = documentTotals(
      message.currency,
      lines.map((line) => new Money(line.lineTotal, message.currency)),
    );
    const totalBase = toBase(total, message.fxRate, baseCurrency);

    const invoiceId = await this.prisma.$transaction(async (tx) => {
      const invoiceDate = businessDateOf(message.invoiceDate);
      const year = invoiceDate.getUTCFullYear();
      const docNo = formatDocNo('PUR', year, await nextDocNo(tx, 'PUR', year));

      const created = await tx.purchaseInvoice.create({
        data: {
          docNo,
          ...(message.supplierInvoiceNo === undefined
            ? {}
            : { supplierInvoiceNo: message.supplierInvoiceNo }),
          supplierId: message.supplierId,
          invoiceDate,
          ...(message.dueDate === undefined
            ? {}
            : { dueDate: businessDateOf(message.dueDate) }),
          currency: message.currency,
          fxRate: message.fxRate,
          subtotal: subtotal.amount.toString(),
          taxAmount: message.taxAmount ?? '0',
          total: total.amount.toString(),
          totalBase: totalBase.amount.toString(),
          ...(message.note === undefined ? {} : { note: message.note }),
          createdBy: message.actor.userId,
          lines: {
            create: message.lines.map((line, index) => {
              const item = resolved.items.get(line.itemId)!;
              return {
                lineNo: index + 1,
                itemId: line.itemId,
                itemSku: item.sku,
                itemName: item.name,
                unitCode: item.unitCode,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                discountAmount: line.discountAmount ?? '0',
                lineTotal: lines[index].lineTotal,
                unitCostBase: lines[index].unitCostBase,
              };
            }),
          },
        },
        select: { id: true },
      });
      return created.id;
    });

    return { ok: true, invoice: await this.snapshot(invoiceId) };
  }

  async update(
    message: PurchaseInvoiceUpdateMessage,
  ): Promise<PurchaseInvoiceUpdateResponse> {
    // The whole decision happens inside the transaction, AFTER the row lock.
    // A snapshot read before the lock belongs to no lock: two concurrent
    // updates both pass the checks, both write, and one is silently lost with
    // a version neither of them derived (the loser bumps a version it read
    // before the winner committed). Re-reading under FOR UPDATE serialises
    // them: the second writer sees the first one's row and either conflicts
    // on expectedVersion or re-prices from the committed lines.
    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockInvoice(tx, message.invoiceId);
      if (!locked) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const current = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
        include: INVOICE_INCLUDE,
      });
      if (current.status !== 'DRAFT') {
        return { ok: false as const, reason: 'not_draft' as const };
      }
      if (
        message.expectedVersion !== undefined &&
        message.expectedVersion !== current.version
      ) {
        return { ok: false as const, reason: 'version_conflict' as const };
      }

      const currency = message.currency ?? current.currency;
      try {
        assertCurrency(currency);
      } catch {
        return { ok: false as const, reason: 'invalid_currency' as const };
      }
      const fxRate = message.fxRate ?? current.fxRate.toString();

      // Re-price every line when the lines, the currency or the rate changed:
      // unitCostBase is derived from all three (06-procurement.md).
      const inputs: PurchaseInvoiceLineInput[] =
        message.lines ??
        current.lines.map((line) => ({
          itemId: line.itemId,
          quantity: line.quantity.toString(),
          unitPrice: line.unitPrice.toString(),
          discountAmount: line.discountAmount.toString(),
        }));
      const resolved = await this.resolveItems(inputs);
      if (resolved.ok === false) {
        return { ok: false as const, reason: 'unknown_item' as const };
      }
      const computed = inputs.map((line) => computeLine(line, currency, fxRate));
      if (computed.some((line) => line === null)) {
        return { ok: false as const, reason: 'invalid_line' as const };
      }
      const lines = computed as ComputedLine[];

      const baseCurrency = getMoneyConfiguration().baseCurrency;
      const subtotal = documentTotals(
        currency,
        lines.map((line) => new Money(line.lineTotal, currency)),
      );
      const total = documentTotals(
        currency,
        lines.map((line) => new Money(line.lineTotal, currency)),
        0,
        0,
        message.taxAmount ?? current.taxAmount.toString(),
      );
      const totalBase = toBase(total, fxRate, baseCurrency);

      if (message.lines !== undefined || message.currency !== undefined) {
        await tx.purchaseInvoiceLine.deleteMany({
          where: { invoiceId: message.invoiceId },
        });
        await tx.purchaseInvoiceLine.createMany({
          data: inputs.map((line, index) => {
            const item = resolved.items.get(line.itemId)!;
            return {
              invoiceId: message.invoiceId,
              lineNo: index + 1,
              itemId: line.itemId,
              itemSku: item.sku,
              itemName: item.name,
              unitCode: item.unitCode,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              discountAmount: line.discountAmount ?? '0',
              lineTotal: lines[index].lineTotal,
              unitCostBase: lines[index].unitCostBase,
            };
          }),
        });
      } else {
        // Only the rate/tax/dates changed: refresh the derived costs in place.
        for (const [index, line] of current.lines.entries()) {
          await tx.purchaseInvoiceLine.update({
            where: { id: line.id },
            data: {
              lineTotal: lines[index].lineTotal,
              unitCostBase: lines[index].unitCostBase,
            },
          });
        }
      }

      await tx.purchaseInvoice.update({
        where: { id: message.invoiceId },
        data: {
          ...(message.supplierInvoiceNo === undefined
            ? {}
            : { supplierInvoiceNo: message.supplierInvoiceNo }),
          ...(message.invoiceDate === undefined
            ? {}
            : { invoiceDate: businessDateOf(message.invoiceDate) }),
          ...(message.dueDate === undefined
            ? {}
            : {
                dueDate:
                  message.dueDate === null
                    ? null
                    : businessDateOf(message.dueDate),
              }),
          currency,
          fxRate,
          subtotal: subtotal.amount.toString(),
          taxAmount: message.taxAmount ?? current.taxAmount.toString(),
          total: total.amount.toString(),
          totalBase: totalBase.amount.toString(),
          ...(message.note === undefined ? {} : { note: message.note }),
          version: current.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      return { ok: true as const };
    });

    if (outcome.ok === false) {
      return outcome;
    }
    return { ok: true, invoice: await this.snapshot(message.invoiceId) };
  }

  async confirm(
    message: PurchaseInvoiceConfirmMessage,
  ): Promise<PurchaseInvoiceConfirmResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockInvoice(tx, message.invoiceId);
      if (!locked) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
        include: INVOICE_INCLUDE,
      });
      if (invoice.status !== 'DRAFT') {
        return { ok: false as const, reason: 'not_draft' as const };
      }
      if (
        message.expectedVersion !== undefined &&
        message.expectedVersion !== invoice.version
      ) {
        return { ok: false as const, reason: 'version_conflict' as const };
      }

      const confirmedAt = new Date();
      await tx.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          status: 'CONFIRMED',
          inventoryStatus: 'PENDING',
          confirmedAt,
          confirmedBy: message.actor.userId,
          version: invoice.version + 1,
          updatedBy: message.actor.userId,
        },
      });

      // The supplier owes-us-relation entry: positive = we owe more.
      await tx.supplierLedgerEntry.create({
        data: {
          supplierId: invoice.supplierId,
          currency: invoice.currency,
          amount: invoice.total.toString(),
          fxRate: invoice.fxRate.toString(),
          baseAmount: invoice.totalBase.toString(),
          entryType: 'INVOICE',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: invoice.id,
          businessDate: invoice.invoiceDate,
          occurredAt: confirmedAt,
          createdBy: message.actor.userId,
          idempotencyKey: `PURCHASE_INVOICE:${invoice.id}:INVOICE`,
        },
      });

      await tx.statusHistory.create({
        data: {
          entityType: 'PurchaseInvoice',
          entityId: invoice.id,
          fromStatus: 'DRAFT',
          toStatus: 'CONFIRMED',
          actorId: message.actor.userId,
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
          version: 1,
          producer: 'procurement',
          occurredAt: confirmedAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: this.confirmedData(invoice),
        }),
        { aggregateType: 'PurchaseInvoice', aggregateId: invoice.id },
      );

      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, invoice: await this.snapshot(message.invoiceId) };
  }

  async cancel(
    message: PurchaseInvoiceCancelMessage,
  ): Promise<PurchaseInvoiceCancelResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockInvoice(tx, message.invoiceId);
      if (!locked) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
      });
      if (invoice.status !== 'CONFIRMED') {
        return { ok: false as const, reason: 'not_confirmed' as const };
      }

      // Rule 2: an invoice with active allocations is voided from the payment
      // side first, never cancelled under a payment.
      const allocations = await tx.supplierPaymentAllocation.count({
        where: { invoiceId: invoice.id, voidedAt: null },
      });
      if (allocations > 0) {
        return { ok: false as const, reason: 'payments_allocated' as const };
      }

      const original = await tx.supplierLedgerEntry.findUnique({
        where: {
          idempotencyKey: `PURCHASE_INVOICE:${invoice.id}:INVOICE`,
        },
        select: { id: true },
      });
      const cancelledAt = new Date();
      await tx.supplierLedgerEntry.create({
        data: {
          supplierId: invoice.supplierId,
          currency: invoice.currency,
          amount: invoice.total.negated().toString(),
          fxRate: invoice.fxRate.toString(),
          baseAmount: invoice.totalBase.negated().toString(),
          entryType: 'INVOICE_CANCEL',
          sourceType: 'PURCHASE_INVOICE',
          sourceId: invoice.id,
          reversalOfId: original?.id ?? null,
          businessDate: invoice.invoiceDate,
          occurredAt: cancelledAt,
          createdBy: message.actor.userId,
          idempotencyKey: `PURCHASE_INVOICE:${invoice.id}:CANCEL`,
        },
      });

      await tx.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          status: 'CANCELLED',
          cancelledAt,
          cancelledBy: message.actor.userId,
          cancelReason: message.reason ?? null,
          version: invoice.version + 1,
          updatedBy: message.actor.userId,
        },
      });

      await tx.statusHistory.create({
        data: {
          entityType: 'PurchaseInvoice',
          entityId: invoice.id,
          fromStatus: 'CONFIRMED',
          toStatus: 'CANCELLED',
          actorId: message.actor.userId,
          ...(message.reason === undefined ? {} : { reason: message.reason }),
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
          version: 1,
          producer: 'procurement',
          occurredAt: cancelledAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            invoiceId: invoice.id,
            reason: message.reason ?? null,
          },
        }),
        { aggregateType: 'PurchaseInvoice', aggregateId: invoice.id },
      );

      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, invoice: await this.snapshot(message.invoiceId) };
  }

  /**
   * M2.8: republish the confirmation of a FAILED invoice. The movement
   * idempotency keys make the replay safe even if the first attempt had
   * partially applied before the failure was reported.
   */
  async retry(
    message: PurchaseInvoiceRetryMessage,
  ): Promise<PurchaseInvoiceRetryResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockInvoice(tx, message.invoiceId);
      if (!locked) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
        include: INVOICE_INCLUDE,
      });
      if (invoice.inventoryStatus !== 'FAILED') {
        return { ok: false as const, reason: 'not_failed' as const };
      }

      await tx.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          inventoryStatus: 'PENDING',
          inventoryError: null,
          updatedBy: message.actor.userId,
        },
      });
      // A cancelled invoice retries its CANCELLATION (its stock is still out
      // there); a confirmed one retries the confirmation.
      const cancelled = invoice.status === 'CANCELLED';
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: cancelled
            ? PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT
            : PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
          version: 1,
          producer: 'procurement',
          occurredAt: new Date().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: cancelled
            ? { invoiceId: invoice.id, reason: invoice.cancelReason }
            : this.confirmedData(invoice),
        }),
        { aggregateType: 'PurchaseInvoice', aggregateId: invoice.id },
      );
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, invoice: await this.snapshot(message.invoiceId) };
  }

  async get(
    message: PurchaseInvoiceGetMessage,
  ): Promise<PurchaseInvoiceGetResponse> {
    const invoice = await this.prisma.purchaseInvoice.findUnique({
      where: { id: message.invoiceId },
      include: INVOICE_INCLUDE,
    });
    if (invoice === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, invoice: toSnapshot(invoice) };
  }

  async list(
    message: PurchaseInvoicesListMessage,
  ): Promise<PurchaseInvoicesListResponse> {
    const where: Prisma.PurchaseInvoiceWhereInput = {
      ...(message.supplierId === undefined
        ? {}
        : { supplierId: message.supplierId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.inventoryStatus === undefined
        ? {}
        : { inventoryStatus: message.inventoryStatus }),
      ...(message.paymentStatus === undefined
        ? {}
        : { paymentStatus: message.paymentStatus }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            invoiceDate: {
              ...(message.from === undefined
                ? {}
                : { gte: businessDateOf(message.from) }),
              ...(message.to === undefined
                ? {}
                : { lte: businessDateOf(message.to) }),
            },
          }),
    };

    const [invoices, total] = await this.prisma.$transaction([
      this.prisma.purchaseInvoice.findMany({
        where,
        include: INVOICE_INCLUDE,
        orderBy: [{ invoiceDate: 'desc' }, { id: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.purchaseInvoice.count({ where }),
    ]);

    return {
      ok: true,
      invoices: invoices.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /** The confirmation payload, shared by confirm and the M2.8 retry. */
  private confirmedData(invoice: InvoiceWithLines) {
    return {
      invoiceId: invoice.id,
      supplierId: invoice.supplierId,
      currency: invoice.currency,
      fxRate: invoice.fxRate.toString(),
      total: invoice.total.toString(),
      totalBase: invoice.totalBase.toString(),
      businessDate: isoDate(invoice.invoiceDate),
      lines: invoice.lines.map((line) => ({
        lineId: line.id,
        itemId: line.itemId,
        quantity: line.quantity.toString(),
        unitCostBase: line.unitCostBase.toString(),
      })),
    };
  }

  private async snapshot(invoiceId: string): Promise<PurchaseInvoiceSnapshot> {
    const invoice = await this.prisma.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: INVOICE_INCLUDE,
    });
    return toSnapshot(invoice);
  }

  /** `SELECT ... FOR UPDATE` on the document row (the confirmation race). */
  private async lockInvoice(
    tx: Prisma.TransactionClient,
    invoiceId: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      'SELECT id FROM purchase_invoices WHERE id = $1::uuid FOR UPDATE',
      invoiceId,
    );
    return rows.length > 0;
  }

  private async resolveItems(
    lines: readonly PurchaseInvoiceLineInput[],
  ): Promise<
    | { ok: true; items: Map<string, ResolvedItem> }
    | { ok: false; missing: string[] }
  > {
    const items = new Map<string, ResolvedItem>();
    const missing: string[] = [];
    for (const itemId of new Set(lines.map((line) => line.itemId))) {
      const item = await this.items.resolve(itemId);
      if (item === null) {
        missing.push(itemId);
      } else {
        items.set(itemId, item);
      }
    }
    return missing.length > 0 ? { ok: false, missing } : { ok: true, items };
  }
}
