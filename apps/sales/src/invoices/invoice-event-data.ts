import type {
  SalesInvoiceCancelledData,
  SalesInvoiceSubmittedData,
} from '@bkdash/contracts';

/**
 * The invoice as the event needs it. `quantity` is a Prisma Decimal in the
 * service and the engine's decimal string in tests; `toString()` covers both.
 */
export interface InvoiceSubmittedSource {
  id: string;
  invoiceNo: string;
  orderId: string | null;
  customerId: string;
  currency: string;
  invoiceDate: Date;
  lines: Array<{
    id: string;
    orderLineId: string | null;
    itemId: string;
    quantity: { toString(): string };
  }>;
}

/**
 * The body of `sales.invoice.submitted.v1`, shared by the confirmation
 * (M4.6) and the stuck-invoice monitor (M4.7.2) so a republished event is
 * byte-identical to the original: `idempotencyKey = INVOICE:{invoiceId}` is
 * deterministic, which is what lets inventory answer a republish from its
 * ledger instead of moving the goods twice.
 */
export function invoiceSubmittedData(
  invoice: InvoiceSubmittedSource,
): SalesInvoiceSubmittedData {
  return {
    invoiceId: invoice.id,
    invoiceNo: invoice.invoiceNo,
    orderId: invoice.orderId,
    customerId: invoice.customerId,
    currency: invoice.currency,
    businessDate: invoice.invoiceDate.toISOString().slice(0, 10),
    idempotencyKey: `INVOICE:${invoice.id}`,
    lines: invoice.lines.map((line) => ({
      lineId: line.id,
      orderLineId: line.orderLineId,
      itemId: line.itemId,
      quantity: line.quantity.toString(),
    })),
  };
}

/**
 * The body of `sales.invoice.cancelled.v1` (M4.9): the invoice's lines with the
 * cost inventory reported, so the restock gives back exactly what left and at
 * exactly what it cost. The quantity is the sold one; a return is a separate
 * document with its own event.
 */
export function invoiceCancelledData(
  invoice: {
    id: string;
    invoiceNo: string;
    invoiceDate: Date;
    lines: Array<{
      id: string;
      itemId: string;
      quantity: { toString(): string };
      unitCostBase: { toString(): string } | null;
    }>;
  },
  reason: string | null,
): SalesInvoiceCancelledData {
  return {
    invoiceId: invoice.id,
    invoiceNo: invoice.invoiceNo,
    reason,
    businessDate: invoice.invoiceDate.toISOString().slice(0, 10),
    lines: invoice.lines.map((line) => ({
      lineId: line.id,
      itemId: line.itemId,
      quantity: line.quantity.toString(),
      unitCostBase: line.unitCostBase?.toString() ?? null,
    })),
  };
}
