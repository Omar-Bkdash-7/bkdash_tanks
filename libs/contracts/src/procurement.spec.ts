import { describe, expect, it } from 'vitest';
import {
  purchaseInvoiceCreateMessageSchema,
  purchaseInvoiceUpdateMessageSchema,
  supplierPaymentCreateMessageSchema,
  supplierPaymentSnapshotSchema,
} from './procurement.js';

const dates = [
  ['purchaseInvoice.invoiceDate', purchaseInvoiceCreateMessageSchema.shape.invoiceDate],
  ['purchaseInvoice.dueDate', purchaseInvoiceCreateMessageSchema.shape.dueDate],
  ['purchaseInvoiceUpdate.invoiceDate', purchaseInvoiceUpdateMessageSchema.shape.invoiceDate],
  ['purchaseInvoiceUpdate.dueDate', purchaseInvoiceUpdateMessageSchema.shape.dueDate],
  ['supplierPayment.paymentDate', supplierPaymentCreateMessageSchema.shape.paymentDate],
  ['supplierPaymentSnapshot.paymentDate', supplierPaymentSnapshotSchema.shape.paymentDate],
] as const;

/**
 * Invoices, due dates and payments are calendar days: an impossible one must
 * be refused at the contract, because the service turns it into a Date and
 * `2026-02-31` silently becomes 3 March — an invoice booked in the wrong
 * period.
 */
describe('procurement business dates', () => {
  it.each(dates)('%s refuses an impossible day', (_name, schema) => {
    expect(schema.safeParse('2026-02-31').success).toBe(false);
    expect(schema.safeParse('2026-04-31').success).toBe(false);
    expect(schema.safeParse('2025-02-29').success).toBe(false);
    expect(schema.safeParse('31/02/2026').success).toBe(false);
  });

  it.each(dates)('%s accepts a real day', (_name, schema) => {
    expect(schema.safeParse('2026-02-28').success).toBe(true);
    expect(schema.safeParse('2024-02-29').success).toBe(true);
  });
});
