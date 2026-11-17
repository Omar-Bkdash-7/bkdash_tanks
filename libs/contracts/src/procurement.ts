import { z } from 'zod';

/**
 * The procurement RPCs of docs/tasks/m2.md M2.6 (`procurement.suppliers.*`)
 * over docs/design/06-procurement.md. Same conventions as the inventory
 * contracts: the message name IS the queue name, payloads are plain validated
 * objects, every schema is `.strict()`, and a business refusal is
 * `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `procurement:read` and `procurement:write` are JWT claims the
 * gateway checks before a message is sent (M2.11); procurement has no users
 * table, so the service records the actor for the audit columns and decides
 * nothing about authorization.
 */

export const PROCUREMENT_SUPPLIERS_CREATE_RPC = 'procurement.suppliers.create';
export const PROCUREMENT_SUPPLIERS_UPDATE_RPC = 'procurement.suppliers.update';
export const PROCUREMENT_SUPPLIERS_GET_RPC = 'procurement.suppliers.get';
export const PROCUREMENT_SUPPLIERS_LIST_RPC = 'procurement.suppliers.list';
export const PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC =
  'procurement.suppliers.deactivate';

/** The caller, recorded as `createdBy`/`updatedBy`. */
const actorField = z.object({ userId: z.uuid() }).strict();

/** `suppliers.code`: the business identifier of the supplier. */
const supplierCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore');

/** ISO 4217 as the design stores it: `CHAR(3)`. */
const currencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code');

export const supplierSnapshotSchema = z
  .object({
    supplierId: z.uuid(),
    code: z.string().min(1).max(20),
    name: z.string().min(1).max(160),
    contactName: z.string().max(120).nullable(),
    phone: z.string().max(20).nullable(),
    email: z.string().max(254).nullable(),
    address: z.string().nullable(),
    taxNumber: z.string().max(40).nullable(),
    defaultCurrency: z.string().length(3).nullable(),
    paymentTermsDays: z.number().int().nullable(),
    notes: z.string().nullable(),
    isActive: z.boolean(),
  })
  .strict();

export type SupplierSnapshot = z.infer<typeof supplierSnapshotSchema>;

export const supplierCreateMessageSchema = z
  .object({
    actor: actorField,
    code: supplierCodeSchema,
    name: z.string().trim().min(1).max(160),
    contactName: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(20).optional(),
    email: z.email().max(254).optional(),
    address: z.string().trim().max(4_000).optional(),
    taxNumber: z.string().trim().min(1).max(40).optional(),
    defaultCurrency: currencySchema.optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

export type SupplierCreateMessage = z.infer<typeof supplierCreateMessageSchema>;

export const supplierCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), supplier: supplierSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.literal('duplicate_code') })
    .strict(),
]);

export type SupplierCreateResponse = z.infer<typeof supplierCreateResponseSchema>;

/** Absent = unchanged, `null` = cleared (the item-update convention). */
export const supplierUpdateMessageSchema = z
  .object({
    actor: actorField,
    supplierId: z.uuid(),
    code: supplierCodeSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    contactName: z.string().trim().min(1).max(120).nullable().optional(),
    phone: z.string().trim().min(6).max(20).nullable().optional(),
    email: z.email().max(254).nullable().optional(),
    address: z.string().trim().max(4_000).nullable().optional(),
    taxNumber: z.string().trim().min(1).max(40).nullable().optional(),
    defaultCurrency: currencySchema.nullable().optional(),
    paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
    notes: z.string().trim().max(4_000).nullable().optional(),
    /** A supplier is deactivated, never deleted. */
    isActive: z.boolean().optional(),
  })
  .strict();

export type SupplierUpdateMessage = z.infer<typeof supplierUpdateMessageSchema>;

export const supplierUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), supplier: supplierSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'duplicate_code']),
    })
    .strict(),
]);

export type SupplierUpdateResponse = z.infer<typeof supplierUpdateResponseSchema>;

export const supplierGetMessageSchema = z
  .object({ supplierId: z.uuid() })
  .strict();

export type SupplierGetMessage = z.infer<typeof supplierGetMessageSchema>;

export const supplierGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), supplier: supplierSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type SupplierGetResponse = z.infer<typeof supplierGetResponseSchema>;

/** Idempotent: deactivating a deactivated supplier answers `{ ok: true }`. */
export const supplierDeactivateMessageSchema = z
  .object({ actor: actorField, supplierId: z.uuid() })
  .strict();

export type SupplierDeactivateMessage = z.infer<
  typeof supplierDeactivateMessageSchema
>;

export const supplierDeactivateResponseSchema = supplierGetResponseSchema;

export type SupplierDeactivateResponse = SupplierGetResponse;

export const suppliersListMessageSchema = z
  .object({
    /** Matches the code, the name, the contact or the phone. */
    search: z.string().trim().min(1).max(120).optional(),
    includeInactive: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type SuppliersListMessage = z.infer<typeof suppliersListMessageSchema>;

export const suppliersListResponseSchema = z
  .object({
    ok: z.literal(true),
    suppliers: z.array(supplierSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type SuppliersListResponse = z.infer<typeof suppliersListResponseSchema>;

export function parseSupplierCreateMessage(
  value: unknown,
): SupplierCreateMessage {
  return supplierCreateMessageSchema.parse(value);
}

export function parseSupplierUpdateMessage(
  value: unknown,
): SupplierUpdateMessage {
  return supplierUpdateMessageSchema.parse(value);
}

export function parseSupplierGetMessage(value: unknown): SupplierGetMessage {
  return supplierGetMessageSchema.parse(value);
}

export function parseSupplierDeactivateMessage(
  value: unknown,
): SupplierDeactivateMessage {
  return supplierDeactivateMessageSchema.parse(value);
}

export function parseSuppliersListMessage(
  value: unknown,
): SuppliersListMessage {
  return suppliersListMessageSchema.parse(value);
}

/* ─── purchase invoices (M2.7) ──────────────────────────────────────────────
 *
 * The document of docs/design/06-procurement.md and flow 2 of 13-flows.md:
 * a DRAFT with lines built from inventory's item snapshots, confirmed in ONE
 * transaction into `CONFIRMED` + `inventoryStatus = PENDING` + an `INVOICE`
 * supplier-ledger entry + `procurement.purchase-invoice.confirmed.v1`. The
 * confirmation does not wait for inventory; M2.8 sets APPLIED/FAILED.
 *
 * Money: `lineTotal = quantity x unitPrice - discountAmount` at the document
 * currency's decimals, `total = sum(lines) + taxAmount`,
 * `totalBase = round(total x fxRate)` and
 * `unitCostBase = round((lineTotal / quantity) x fxRate, 6)` — the number
 * inventory receives. All decimals travel as strings (02-conventions.md).
 */

export const PROCUREMENT_INVOICES_CREATE_RPC =
  'procurement.purchase-invoices.create';
export const PROCUREMENT_INVOICES_UPDATE_RPC =
  'procurement.purchase-invoices.update';
export const PROCUREMENT_INVOICES_CONFIRM_RPC =
  'procurement.purchase-invoices.confirm';
export const PROCUREMENT_INVOICES_CANCEL_RPC =
  'procurement.purchase-invoices.cancel';
export const PROCUREMENT_INVOICES_GET_RPC = 'procurement.purchase-invoices.get';
export const   PROCUREMENT_INVOICES_LIST_RPC =
  'procurement.purchase-invoices.list';


/** `purchase_invoices.status`. */
export const purchaseStatusSchema = z.enum([
  'DRAFT',
  'CONFIRMED',
  'CANCELLED',
]);
export type ContractPurchaseStatus = z.infer<typeof purchaseStatusSchema>;

/** `purchase_invoices.inventoryStatus` (06-procurement.md rule 3). */
export const syncStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPLIED',
  'FAILED',
]);
export type ContractSyncStatus = z.infer<typeof syncStatusSchema>;

export const paymentStatusSchema = z.enum(['UNPAID', 'PARTIAL', 'PAID']);
export type ContractPaymentStatus = z.infer<typeof paymentStatusSchema>;

/** Positive dec(18,3) — a purchase line quantity. */
const lineQuantitySchema = z
  .string()
  .regex(
    /^\d{1,15}(\.\d{1,3})?$/,
    'must be a non-negative decimal with at most 3 fraction digits',
  )
  .refine((value) => Number(value) > 0, 'must be greater than zero');

/** dec(18,6) unit price in the document currency. */
const unitPriceSchema = z
  .string()
  .regex(
    /^\d{1,10}(\.\d{1,6})?$/,
    'must be a non-negative decimal with at most 6 fraction digits',
  );

/** dec(18,2) money amount in the document currency. */
const amount2Schema = z
  .string()
  .regex(
    /^\d{1,15}(\.\d{1,2})?$/,
    'must be a non-negative decimal with at most 2 fraction digits',
  );

/** dec(18,6) exchange rate: BASE units per one document unit, > 0. */
const fxRateSchema = z
  .string()
  .regex(
    /^\d{1,10}(\.\d{1,6})?$/,
    'must be a non-negative decimal with at most 6 fraction digits',
  )
  .refine((value) => Number(value) > 0, 'fxRate must be greater than zero');

export const purchaseInvoiceLineInputSchema = z
  .object({
    itemId: z.uuid(),
    quantity: lineQuantitySchema,
    unitPrice: unitPriceSchema,
    discountAmount: amount2Schema.optional(),
  })
  .strict();

export type PurchaseInvoiceLineInput = z.infer<
  typeof purchaseInvoiceLineInputSchema
>;

export const purchaseInvoiceCreateMessageSchema = z
  .object({
    actor: actorField,
    supplierId: z.uuid(),
    /** The supplier's own invoice number. */
    supplierInvoiceNo: z.string().trim().min(1).max(60).optional(),
    invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dueDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    currency: currencySchema,
    fxRate: fxRateSchema,
    /** Informational in v1; not part of cost. */
    taxAmount: amount2Schema.optional(),
    note: z.string().trim().max(4_000).optional(),
    lines: z.array(purchaseInvoiceLineInputSchema).min(1).max(500),
  })
  .strict();

export type PurchaseInvoiceCreateMessage = z.infer<
  typeof purchaseInvoiceCreateMessageSchema
>;

export const purchaseInvoiceLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    lineNo: z.number().int().min(1),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    quantity: z.string(),
    unitPrice: z.string(),
    discountAmount: z.string(),
    lineTotal: z.string(),
    unitCostBase: z.string(),
  })
  .strict();

export type PurchaseInvoiceLineSnapshot = z.infer<
  typeof purchaseInvoiceLineSnapshotSchema
>;

export const purchaseInvoiceSnapshotSchema = z
  .object({
    invoiceId: z.uuid(),
    docNo: z.string().min(1).max(30),
    supplierInvoiceNo: z.string().max(60).nullable(),
    supplierId: z.uuid(),
    status: purchaseStatusSchema,
    inventoryStatus: syncStatusSchema,
    inventoryError: z.string().nullable(),
    invoiceDate: z.string(),
    dueDate: z.string().nullable(),
    currency: z.string().length(3),
    fxRate: z.string(),
    subtotal: z.string(),
    taxAmount: z.string(),
    total: z.string(),
    totalBase: z.string(),
    paidAmount: z.string(),
    paymentStatus: paymentStatusSchema,
    note: z.string().nullable(),
    version: z.number().int().min(1),
    confirmedAt: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    cancelledBy: z.uuid().nullable(),
    cancelReason: z.string().nullable(),
    lines: z.array(purchaseInvoiceLineSnapshotSchema),
  })
  .strict();

export type PurchaseInvoiceSnapshot = z.infer<
  typeof purchaseInvoiceSnapshotSchema
>;

export const purchaseInvoiceCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'supplier_not_found',
        'unknown_item',
        'invalid_currency',
        'invalid_line',
      ]),
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type PurchaseInvoiceCreateResponse = z.infer<
  typeof purchaseInvoiceCreateResponseSchema
>;

export const purchaseInvoiceUpdateMessageSchema = z
  .object({
    actor: actorField,
    invoiceId: z.uuid(),
    supplierInvoiceNo: z.string().trim().min(1).max(60).nullable().optional(),
    invoiceDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    dueDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    currency: currencySchema.optional(),
    fxRate: fxRateSchema.optional(),
    taxAmount: amount2Schema.optional(),
    note: z.string().trim().max(4_000).nullable().optional(),
    /** Replaces the draft's lines wholesale. */
    lines: z.array(purchaseInvoiceLineInputSchema).min(1).max(500).optional(),
    /** Optimistic lock: refuse when the document moved since it was read. */
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type PurchaseInvoiceUpdateMessage = z.infer<
  typeof purchaseInvoiceUpdateMessageSchema
>;

export const purchaseInvoiceUpdateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_draft',
        'version_conflict',
        'unknown_item',
        'invalid_currency',
        'invalid_line',
      ]),
    })
    .strict(),
]);

export type PurchaseInvoiceUpdateResponse = z.infer<
  typeof purchaseInvoiceUpdateResponseSchema
>;

export const purchaseInvoiceConfirmMessageSchema = z
  .object({
    actor: actorField,
    invoiceId: z.uuid(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type PurchaseInvoiceConfirmMessage = z.infer<
  typeof purchaseInvoiceConfirmMessageSchema
>;

export const purchaseInvoiceConfirmResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_draft', 'version_conflict']),
    })
    .strict(),
]);

export type PurchaseInvoiceConfirmResponse = z.infer<
  typeof purchaseInvoiceConfirmResponseSchema
>;

export const purchaseInvoiceCancelMessageSchema = z
  .object({
    actor: actorField,
    invoiceId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type PurchaseInvoiceCancelMessage = z.infer<
  typeof purchaseInvoiceCancelMessageSchema
>;

export const purchaseInvoiceCancelResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_confirmed', 'payments_allocated']),
    })
    .strict(),
]);

export type PurchaseInvoiceCancelResponse = z.infer<
  typeof purchaseInvoiceCancelResponseSchema
>;

export const purchaseInvoiceGetMessageSchema = z
  .object({ invoiceId: z.uuid() })
  .strict();

export type PurchaseInvoiceGetMessage = z.infer<
  typeof purchaseInvoiceGetMessageSchema
>;

export const purchaseInvoiceGetResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type PurchaseInvoiceGetResponse = z.infer<
  typeof purchaseInvoiceGetResponseSchema
>;

export const purchaseInvoicesListMessageSchema = z
  .object({
    supplierId: z.uuid().optional(),
    status: purchaseStatusSchema.optional(),
    inventoryStatus: syncStatusSchema.optional(),
    paymentStatus: paymentStatusSchema.optional(),
    /** Inclusive `invoiceDate` bounds. */
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type PurchaseInvoicesListMessage = z.infer<
  typeof purchaseInvoicesListMessageSchema
>;

export const purchaseInvoicesListResponseSchema = z
  .object({
    ok: z.literal(true),
    invoices: z.array(purchaseInvoiceSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type PurchaseInvoicesListResponse = z.infer<
  typeof purchaseInvoicesListResponseSchema
>;

/** M2.8: republish the confirmation of an invoice whose sync FAILED. */
export const PROCUREMENT_INVOICES_RETRY_RPC =
  'procurement.purchase-invoices.retry';

export const purchaseInvoiceRetryMessageSchema = z
  .object({ actor: actorField, invoiceId: z.uuid() })
  .strict();

export type PurchaseInvoiceRetryMessage = z.infer<
  typeof purchaseInvoiceRetryMessageSchema
>;

export const purchaseInvoiceRetryResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), invoice: purchaseInvoiceSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_failed']),
    })
    .strict(),
]);

export type PurchaseInvoiceRetryResponse = z.infer<
  typeof purchaseInvoiceRetryResponseSchema
>;

export function parsePurchaseInvoiceRetryMessage(
  value: unknown,
): PurchaseInvoiceRetryMessage {
  return purchaseInvoiceRetryMessageSchema.parse(value);
}

export function parsePurchaseInvoiceCreateMessage(
  value: unknown,
): PurchaseInvoiceCreateMessage {
  return purchaseInvoiceCreateMessageSchema.parse(value);
}

export function parsePurchaseInvoiceUpdateMessage(
  value: unknown,
): PurchaseInvoiceUpdateMessage {
  return purchaseInvoiceUpdateMessageSchema.parse(value);
}

export function parsePurchaseInvoiceConfirmMessage(
  value: unknown,
): PurchaseInvoiceConfirmMessage {
  return purchaseInvoiceConfirmMessageSchema.parse(value);
}

export function parsePurchaseInvoiceCancelMessage(
  value: unknown,
): PurchaseInvoiceCancelMessage {
  return purchaseInvoiceCancelMessageSchema.parse(value);
}

export function parsePurchaseInvoiceGetMessage(
  value: unknown,
): PurchaseInvoiceGetMessage {
  return purchaseInvoiceGetMessageSchema.parse(value);
}

export function parsePurchaseInvoicesListMessage(
  value: unknown,
): PurchaseInvoicesListMessage {
  return purchaseInvoicesListMessageSchema.parse(value);
}

/**
 * Supplier payments and allocation (M2.9, 06-procurement.md, flow 4 of
 * 13-flows.md). A payment has two sides: the tender (what was handed over, in
 * its own currency and with its own rate to BASE) and the settle side (the
 * debt it settles, which is the only currency allocations may touch).
 *
 * `idempotencyKey` is the message's Idempotency-Key: a repeated request with
 * the same key returns the first answer instead of writing a second payment.
 */
export const PROCUREMENT_PAYMENTS_CREATE_RPC = 'procurement.payments.create';
export const PROCUREMENT_PAYMENTS_VOID_RPC = 'procurement.payments.void';
export const PROCUREMENT_PAYMENTS_GET_RPC = 'procurement.payments.get';
export const PROCUREMENT_PAYMENTS_LIST_RPC = 'procurement.payments.list';

export const paymentMethodSchema = z.enum(['CASH', 'BANK_TRANSFER', 'OTHER']);
export type ContractPaymentMethod = z.infer<typeof paymentMethodSchema>;

export const paymentDocStatusSchema = z.enum(['CONFIRMED', 'VOIDED']);
export type ContractPaymentDocStatus = z.infer<
  typeof paymentDocStatusSchema
>;

/** `idempotency_keys.key` is VARCHAR(100). */
const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/);

/** A manual allocation: one invoice, one amount in the settle currency. */
export const supplierPaymentAllocationInputSchema = z
  .object({
    invoiceId: z.uuid(),
    amount: amount2Schema.refine(
      (value) => Number(value) > 0,
      'an allocation must be greater than zero',
    ),
  })
  .strict();

export const supplierPaymentAllocationSnapshotSchema = z
  .object({
    allocationId: z.uuid(),
    invoiceId: z.uuid(),
    amount: z.string(),
  })
  .strict();

export type SupplierPaymentAllocationSnapshot = z.infer<
  typeof supplierPaymentAllocationSnapshotSchema
>;

export const supplierPaymentSnapshotSchema = z
  .object({
    paymentId: z.uuid(),
    docNo: z.string().min(1).max(30),
    supplierId: z.uuid(),
    status: paymentDocStatusSchema,
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    tenderCurrency: z.string().length(3),
    tenderAmount: z.string(),
    fxRate: z.string(),
    baseAmount: z.string(),
    settleCurrency: z.string().length(3),
    settleAmount: z.string(),
    method: paymentMethodSchema,
    accountId: z.uuid().nullable(),
    reference: z.string().nullable(),
    note: z.string().nullable(),
    /** The part of `settleAmount` that settled no invoice: a supplier credit. */
    unallocated: z.string(),
    voidedAt: z.string().nullable(),
    voidedBy: z.uuid().nullable(),
    voidReason: z.string().nullable(),
    allocations: z.array(supplierPaymentAllocationSnapshotSchema),
  })
  .strict();

export type SupplierPaymentSnapshot = z.infer<
  typeof supplierPaymentSnapshotSchema
>;

export const supplierPaymentCreateMessageSchema = z
  .object({
    actor: actorField,
    supplierId: z.uuid(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    tenderCurrency: currencySchema,
    tenderAmount: amount2Schema.refine(
      (value) => Number(value) > 0,
      'the tender must be greater than zero',
    ),
    /** BASE units per tender unit; 1 (and only 1) when the tender is BASE. */
    fxRate: fxRateSchema.optional(),
    settleCurrency: currencySchema,
    /** Defaults to the tender amount when both currencies are equal. */
    settleAmount: amount2Schema
      .refine((value) => Number(value) > 0, 'the settle amount must be positive')
      .optional(),
    method: paymentMethodSchema,
    accountId: z.uuid().optional(),
    reference: z.string().trim().max(80).optional(),
    note: z.string().trim().max(4_000).optional(),
    /** Manual allocation; omitted = oldest due first (06-procurement.md §1). */
    allocations: z
      .array(supplierPaymentAllocationInputSchema)
      .min(1)
      .max(200)
      .optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict();

export type SupplierPaymentCreateMessage = z.infer<
  typeof supplierPaymentCreateMessageSchema
>;

export const supplierPaymentCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: supplierPaymentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'supplier_not_found',
        'invalid_currency',
        'invalid_amount',
        'invalid_fx_rate',
        'invalid_allocation',
        'allocation_exceeds_outstanding',
        'allocation_exceeds_payment',
        'key_conflict',
        'request_in_progress',
      ]),
    })
    .strict(),
]);

export type SupplierPaymentCreateResponse = z.infer<
  typeof supplierPaymentCreateResponseSchema
>;

export const supplierPaymentVoidMessageSchema = z
  .object({
    actor: actorField,
    paymentId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type SupplierPaymentVoidMessage = z.infer<
  typeof supplierPaymentVoidMessageSchema
>;

export const supplierPaymentVoidResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: supplierPaymentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'already_voided']),
    })
    .strict(),
]);

export type SupplierPaymentVoidResponse = z.infer<
  typeof supplierPaymentVoidResponseSchema
>;

export const supplierPaymentGetMessageSchema = z
  .object({ paymentId: z.uuid() })
  .strict();

export type SupplierPaymentGetMessage = z.infer<
  typeof supplierPaymentGetMessageSchema
>;

export const supplierPaymentGetResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), payment: supplierPaymentSnapshotSchema })
    .strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type SupplierPaymentGetResponse = z.infer<
  typeof supplierPaymentGetResponseSchema
>;

export const supplierPaymentsListMessageSchema = z
  .object({
    supplierId: z.uuid().optional(),
    status: paymentDocStatusSchema.optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type SupplierPaymentsListMessage = z.infer<
  typeof supplierPaymentsListMessageSchema
>;

export const supplierPaymentsListResponseSchema = z
  .object({
    ok: z.literal(true),
    payments: z.array(supplierPaymentSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type SupplierPaymentsListResponse = z.infer<
  typeof supplierPaymentsListResponseSchema
>;

export function parseSupplierPaymentCreateMessage(
  value: unknown,
): SupplierPaymentCreateMessage {
  return supplierPaymentCreateMessageSchema.parse(value);
}

export function parseSupplierPaymentVoidMessage(
  value: unknown,
): SupplierPaymentVoidMessage {
  return supplierPaymentVoidMessageSchema.parse(value);
}

export function parseSupplierPaymentGetMessage(
  value: unknown,
): SupplierPaymentGetMessage {
  return supplierPaymentGetMessageSchema.parse(value);
}

export function parseSupplierPaymentsListMessage(
  value: unknown,
): SupplierPaymentsListMessage {
  return supplierPaymentsListMessageSchema.parse(value);
}

/**
 * Statements, open invoices and the go-live opening balance (M2.10,
 * 06-procurement.md, flow 5 of 13-flows.md).
 *
 * A supplier's balance is per currency — never a merged number — and it is the
 * sum of its ledger's `amount`. The statement reports the balance before
 * `from`, the entries inside the window and the balance after it; the aging
 * report buckets what is still outstanding by how late it is.
 */
export const PROCUREMENT_SUPPLIERS_STATEMENT_RPC =
  'procurement.suppliers.statement';
export const PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC =
  'procurement.suppliers.open-invoices';
export const PROCUREMENT_SUPPLIERS_OPENING_BALANCE_RPC =
  'procurement.suppliers.opening-balance';
export const PROCUREMENT_SUPPLIERS_RECONCILE_RPC = 'procurement.suppliers.reconcile';

export const partyEntryTypeSchema = z.enum([
  'OPENING_BALANCE',
  'INVOICE',
  'INVOICE_CANCEL',
  'PAYMENT',
  'PAYMENT_VOID',
  'ADJUSTMENT',
]);
export type ContractPartyEntryType = z.infer<typeof partyEntryTypeSchema>;

/** A signed dec(18,2): a credit sits on the negative side. */
const signedAmount2Schema = z
  .string()
  .regex(
    /^-?\d{1,15}(\.\d{1,2})?$/,
    'must be a signed decimal with at most 2 fraction digits',
  );

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const supplierStatementEntrySchema = z
  .object({
    entryId: z.uuid(),
    entryType: partyEntryTypeSchema,
    amount: z.string(),
    fxRate: z.string(),
    baseAmount: z.string(),
    sourceType: z.string(),
    sourceId: z.uuid().nullable(),
    reversalOfId: z.uuid().nullable(),
    businessDate: isoDateSchema,
    occurredAt: z.string(),
    note: z.string().nullable(),
  })
  .strict();

export type SupplierStatementEntry = z.infer<
  typeof supplierStatementEntrySchema
>;

export const supplierStatementMessageSchema = z
  .object({
    supplierId: z.uuid(),
    currency: currencySchema,
    /** Inclusive window on `businessDate`; omitted = the whole history. */
    from: isoDateSchema.optional(),
    to: isoDateSchema.optional(),
  })
  .strict();

export type SupplierStatementMessage = z.infer<
  typeof supplierStatementMessageSchema
>;

export const supplierStatementResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      supplierId: z.uuid(),
      supplierName: z.string(),
      currency: z.string().length(3),
      /** Sum of `amount` before `from`. */
      openingBalance: z.string(),
      entries: z.array(supplierStatementEntrySchema),
      /** openingBalance + the window's entries = sum of `amount` up to `to`. */
      closingBalance: z.string(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['supplier_not_found', 'invalid_currency']),
    })
    .strict(),
]);

export type SupplierStatementResponse = z.infer<
  typeof supplierStatementResponseSchema
>;

export const agingBucketSchema = z.enum([
  'NOT_DUE',
  'DUE_1_30',
  'DUE_31_60',
  'DUE_61_90',
  'DUE_90_PLUS',
]);
export type ContractAgingBucket = z.infer<typeof agingBucketSchema>;

export const openInvoiceRowSchema = z
  .object({
    invoiceId: z.uuid(),
    docNo: z.string(),
    supplierId: z.uuid(),
    currency: z.string().length(3),
    invoiceDate: isoDateSchema,
    dueDate: isoDateSchema.nullable(),
    total: z.string(),
    paidAmount: z.string(),
    outstanding: z.string(),
    /** Days past the due date (today's date when undated); 0 or less = not due. */
    daysOverdue: z.number().int(),
    bucket: agingBucketSchema,
  })
  .strict();

export type OpenInvoiceRow = z.infer<typeof openInvoiceRowSchema>;

export const openInvoicesMessageSchema = z
  .object({
    supplierId: z.uuid().optional(),
    currency: currencySchema.optional(),
    /** The day the aging is computed on; defaults to today. */
    asOf: isoDateSchema.optional(),
  })
  .strict();

export type OpenInvoicesMessage = z.infer<typeof openInvoicesMessageSchema>;

export const openInvoicesResponseSchema = z
  .object({
    ok: z.literal(true),
    asOf: isoDateSchema,
    rows: z.array(openInvoiceRowSchema),
    totals: z.array(
      z.object({ currency: z.string().length(3), outstanding: z.string() }).strict(),
    ),
    buckets: z.array(
      z
        .object({ bucket: agingBucketSchema, outstanding: z.string() })
        .strict(),
    ),
  })
  .strict();

export type OpenInvoicesResponse = z.infer<typeof openInvoicesResponseSchema>;

export const supplierOpeningBalanceMessageSchema = z
  .object({
    actor: actorField,
    supplierId: z.uuid(),
    currency: currencySchema,
    /** Signed, positive = we owe the supplier (02-conventions.md). */
    amount: signedAmount2Schema.refine(
      (value) => Number(value) !== 0,
      'an opening balance cannot be zero',
    ),
    businessDate: isoDateSchema,
    /** BASE per unit of `currency`; pinned to 1 for the BASE currency. */
    fxRate: fxRateSchema.optional(),
    note: z.string().trim().max(4_000).optional(),
    /** Allow it even though the supplier already has entries. */
    allowNonEmpty: z.boolean().optional(),
  })
  .strict();

export type SupplierOpeningBalanceMessage = z.infer<
  typeof supplierOpeningBalanceMessageSchema
>;

export const supplierOpeningBalanceResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), entry: supplierStatementEntrySchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'supplier_not_found',
        'invalid_currency',
        'invalid_fx_rate',
        'entries_exist',
        'already_opened',
      ]),
    })
    .strict(),
]);

export type SupplierOpeningBalanceResponse = z.infer<
  typeof supplierOpeningBalanceResponseSchema
>;

export const reconcileMessageSchema = z
  .object({ supplierId: z.uuid().optional() })
  .strict();

export type ReconcileMessage = z.infer<typeof reconcileMessageSchema>;

export const reconcileRepairSchema = z
  .object({
    invoiceId: z.uuid(),
    docNo: z.string(),
    storedPaidAmount: z.string(),
    actualPaidAmount: z.string(),
    storedPaymentStatus: paymentStatusSchema,
    actualPaymentStatus: paymentStatusSchema,
  })
  .strict();

export type ReconcileRepair = z.infer<typeof reconcileRepairSchema>;

export const reconcileResponseSchema = z
  .object({
    ok: z.literal(true),
    checked: z.number().int().min(0),
    repairs: z.array(reconcileRepairSchema),
  })
  .strict();

export type ReconcileResponse = z.infer<typeof reconcileResponseSchema>;

export function parseSupplierStatementMessage(
  value: unknown,
): SupplierStatementMessage {
  return supplierStatementMessageSchema.parse(value);
}

export function parseOpenInvoicesMessage(value: unknown): OpenInvoicesMessage {
  return openInvoicesMessageSchema.parse(value);
}

export function parseSupplierOpeningBalanceMessage(
  value: unknown,
): SupplierOpeningBalanceMessage {
  return supplierOpeningBalanceMessageSchema.parse(value);
}

export function parseReconcileMessage(value: unknown): ReconcileMessage {
  return reconcileMessageSchema.parse(value);
}
