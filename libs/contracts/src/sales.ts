import { z } from 'zod';

/**
 * The sales master-data RPCs of docs/tasks/m4.md M4.2 (`sales.customers.*`,
 * `sales.price-lists.*`) over docs/design/08-sales.md. Same conventions as the
 * procurement and production contracts: the message name IS the queue name,
 * payloads are plain validated objects, every schema is `.strict()`, and a
 * business refusal is `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `sales:read` and `sales:write` are JWT claims the gateway
 * checks before a message is sent (M4.11); sales has no users table, so the
 * service records the actor on the audit columns and decides nothing about
 * authorization.
 */

export const SALES_CUSTOMERS_CREATE_RPC = 'sales.customers.create';
export const SALES_CUSTOMERS_UPDATE_RPC = 'sales.customers.update';
export const SALES_CUSTOMERS_GET_RPC = 'sales.customers.get';
export const SALES_CUSTOMERS_LIST_RPC = 'sales.customers.list';
export const SALES_CUSTOMERS_APPROVE_RPC = 'sales.customers.approve';
export const SALES_CUSTOMERS_MERGE_RPC = 'sales.customers.merge';
export const SALES_PRICE_LISTS_CREATE_RPC = 'sales.price-lists.create';
export const SALES_PRICE_LISTS_UPDATE_RPC = 'sales.price-lists.update';
export const SALES_PRICE_LISTS_GET_RPC = 'sales.price-lists.get';
export const SALES_PRICE_LISTS_LIST_RPC = 'sales.price-lists.list';
export const SALES_PRICE_LISTS_UPSERT_ITEM_RPC = 'sales.price-lists.items.upsert';
export const SALES_PRICE_LISTS_REMOVE_ITEM_RPC = 'sales.price-lists.items.remove';
export const SALES_ORDERS_CREATE_RPC = 'sales.orders.create';
export const SALES_ORDERS_GET_RPC = 'sales.orders.get';
export const SALES_ORDERS_LIST_RPC = 'sales.orders.list';
export const SALES_ORDERS_CONFIRM_RPC = 'sales.orders.confirm';
export const SALES_ORDERS_CANCEL_RPC = 'sales.orders.cancel';
export const SALES_ORDERS_REJECT_RPC = 'sales.orders.reject';

/** The caller, recorded as `createdBy`/`updatedBy`/`updatedBy` of the item. */
const actorField = z.object({ userId: z.uuid() }).strict();

/** `customers.code` and `price_lists.code`. */
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore');

/** ISO 4217 as the design stores it: `CHAR(3)`. */
export const salesCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code');

/** dec(18,2) on the wire. */
const amountSchema = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'must be an amount with at most two decimals');

/** dec(18,6) on the wire: unit prices. */
const priceSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a price with at most six decimals');

/** dec(18,3) on the wire: quantity tiers, which are positive (min_qty > 0). */
const quantitySchema = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,3})?$/, 'must be a quantity with at most three decimals')
  .refine((value) => Number(value) > 0, 'must be greater than zero');

export const customerTypeSchema = z.enum(['WHOLESALE', 'RETAIL', 'WALK_IN']);
export type ContractCustomerType = z.infer<typeof customerTypeSchema>;

/**
 * `MERGED` is set by the merge of M4.3; a customer document never moves back
 * out of it.
 */
export const customerStatusSchema = z.enum([
  'PENDING_APPROVAL',
  'ACTIVE',
  'BLOCKED',
  'MERGED',
]);
export type ContractCustomerStatus = z.infer<typeof customerStatusSchema>;

export const customerSnapshotSchema = z
  .object({
    customerId: z.uuid(),
    code: z.string().min(1).max(20),
    type: customerTypeSchema,
    status: customerStatusSchema,
    name: z.string().min(1).max(160),
    contactName: z.string().max(120).nullable(),
    phone: z.string().max(20).nullable(),
    email: z.string().max(254).nullable(),
    address: z.string().nullable(),
    city: z.string().max(80).nullable(),
    /** CUSTOMER user in `auth` (soft reference). */
    userId: z.uuid().nullable(),
    priceListId: z.uuid().nullable(),
    /** null = no limit, 0 = cash only. */
    creditLimitBase: z.string().nullable(),
    paymentTermsDays: z.number().int().nullable(),
    taxNumber: z.string().max(40).nullable(),
    mergedIntoId: z.uuid().nullable(),
    notes: z.string().nullable(),
  })
  .strict();

export type CustomerSnapshot = z.infer<typeof customerSnapshotSchema>;

export const customerCreateMessageSchema = z
  .object({
    actor: actorField,
    code: codeSchema,
    type: customerTypeSchema,
    /**
     * Staff create master data that is immediately usable; self-registration
     * (M4.3) passes PENDING_APPROVAL explicitly.
     */
    status: customerStatusSchema.optional(),
    name: z.string().trim().min(1).max(160),
    contactName: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(20).optional(),
    email: z.email().max(254).optional(),
    address: z.string().trim().max(4_000).optional(),
    city: z.string().trim().min(1).max(80).optional(),
    userId: z.uuid().optional(),
    priceListId: z.uuid().optional(),
    creditLimitBase: amountSchema.optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    taxNumber: z.string().trim().min(1).max(40).optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

export type CustomerCreateMessage = z.infer<typeof customerCreateMessageSchema>;

export const customerCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['duplicate_code', 'unknown_price_list', 'duplicate_user']),
    })
    .strict(),
]);

export type CustomerCreateResponse = z.infer<typeof customerCreateResponseSchema>;

/** Absent = unchanged, `null` = cleared (the item-update convention). */
export const customerUpdateMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    code: codeSchema.optional(),
    type: customerTypeSchema.optional(),
    status: customerStatusSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    contactName: z.string().trim().min(1).max(120).nullable().optional(),
    phone: z.string().trim().min(6).max(20).nullable().optional(),
    email: z.email().max(254).nullable().optional(),
    address: z.string().trim().max(4_000).nullable().optional(),
    city: z.string().trim().min(1).max(80).nullable().optional(),
    priceListId: z.uuid().nullable().optional(),
    creditLimitBase: amountSchema.nullable().optional(),
    paymentTermsDays: z.number().int().min(0).max(365).nullable().optional(),
    taxNumber: z.string().trim().min(1).max(40).nullable().optional(),
    notes: z.string().trim().max(4_000).nullable().optional(),
  })
  .strict();

export type CustomerUpdateMessage = z.infer<typeof customerUpdateMessageSchema>;

export const customerUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'duplicate_code',
        'unknown_price_list',
        'merged_customer',
      ]),
    })
    .strict(),
]);

export type CustomerUpdateResponse = z.infer<typeof customerUpdateResponseSchema>;

export const customerGetMessageSchema = z
  .object({ customerId: z.uuid() })
  .strict();

export type CustomerGetMessage = z.infer<typeof customerGetMessageSchema>;

export const customerGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type CustomerGetResponse = z.infer<typeof customerGetResponseSchema>;

/**
 * Staff approval of a self-registered customer (M4.3, 08-sales.md rule 6):
 * the type and the price list are the staff member's decision, and the
 * account behind the customer is what makes the approval meaningful — a
 * customer without a `userId` is not waiting for one (`not_registered`).
 * `locale` is the language of the approval email.
 */
export const customerApproveMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    type: customerTypeSchema,
    priceListId: z.uuid().optional(),
    locale: z.enum(['ar', 'en']).default('ar'),
  })
  .strict();

export type CustomerApproveMessage = z.infer<
  typeof customerApproveMessageSchema
>;

export const customerApproveResponseSchema = z.union([
  z.object({ ok: z.literal(true), customer: customerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'merged_customer',
        'unknown_price_list',
        'not_registered',
      ]),
    })
    .strict(),
]);

export type CustomerApproveResponse = z.infer<
  typeof customerApproveResponseSchema
>;

/**
 * Merge a self-registered customer into an existing one (rule 6): the
 * `userId` moves to the target, the source stays as a `MERGED` tombstone
 * pointing at it, and only one active record keeps the account.
 */
export const customerMergeMessageSchema = z
  .object({
    actor: actorField,
    customerId: z.uuid(),
    intoCustomerId: z.uuid(),
  })
  .strict();

export type CustomerMergeMessage = z.infer<typeof customerMergeMessageSchema>;

export const customerMergeResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      customer: customerSnapshotSchema,
      merged: customerSnapshotSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'self_merge',
        'merged_customer',
        'not_registered',
        'target_not_available',
        'target_has_user',
      ]),
    })
    .strict(),
]);

export type CustomerMergeResponse = z.infer<typeof customerMergeResponseSchema>;

export const customersListMessageSchema = z
  .object({
    /** Matches the code, the name, the contact, the phone or the email. */
    search: z.string().trim().min(1).max(120).optional(),
    type: customerTypeSchema.optional(),
    status: customerStatusSchema.optional(),
    priceListId: z.uuid().optional(),
    /** Merged records are dead by design; the default list hides them. */
    includeMerged: z.boolean().default(false),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type CustomersListMessage = z.infer<typeof customersListMessageSchema>;

export const customersListResponseSchema = z
  .object({
    ok: z.literal(true),
    customers: z.array(customerSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type CustomersListResponse = z.infer<typeof customersListResponseSchema>;

/* ─── price lists ─────────────────────────────────────────────────────────── */

export const priceListItemSnapshotSchema = z
  .object({
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    currency: z.string().length(3),
    /** The tier's floor; the applied price is the highest tier at or below. */
    minQty: z.string(),
    unitPrice: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PriceListItemSnapshot = z.infer<
  typeof priceListItemSnapshotSchema
>;

export const priceListSnapshotSchema = z
  .object({
    priceListId: z.uuid(),
    code: z.string().min(1).max(20),
    name: z.string().min(1).max(80),
    isDefault: z.boolean(),
    isActive: z.boolean(),
  })
  .strict();

export type PriceListSnapshot = z.infer<typeof priceListSnapshotSchema>;

/** `get` and every write answer the list with its items. */
export const priceListDetailSchema = priceListSnapshotSchema
  .extend({ items: z.array(priceListItemSnapshotSchema) })
  .strict();

export type PriceListDetail = z.infer<typeof priceListDetailSchema>;

/** One price per (item, currency, quantity tier). */
export const priceListItemInputSchema = z
  .object({
    itemId: z.uuid(),
    currency: salesCurrencySchema,
    minQty: quantitySchema.default('1'),
    unitPrice: priceSchema,
  })
  .strict();

export type PriceListItemInput = z.infer<typeof priceListItemInputSchema>;

export const priceListCreateMessageSchema = z
  .object({
    actor: actorField,
    code: codeSchema,
    name: z.string().trim().min(1).max(80),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
    items: z.array(priceListItemInputSchema).min(1).max(200).optional(),
  })
  .strict();

export type PriceListCreateMessage = z.infer<typeof priceListCreateMessageSchema>;

export const priceListCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'duplicate_code',
        'unknown_item',
        'archived_item',
        'duplicate_item_tier',
      ]),
    })
    .strict(),
]);

export type PriceListCreateResponse = z.infer<
  typeof priceListCreateResponseSchema
>;

/** Items are changed through the two item RPCs, never by replacement here. */
export const priceListUpdateMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    code: codeSchema.optional(),
    name: z.string().trim().min(1).max(80).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export type PriceListUpdateMessage = z.infer<typeof priceListUpdateMessageSchema>;

export const priceListUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'duplicate_code']),
    })
    .strict(),
]);

export type PriceListUpdateResponse = z.infer<
  typeof priceListUpdateResponseSchema
>;

export const priceListGetMessageSchema = z
  .object({ priceListId: z.uuid() })
  .strict();

export type PriceListGetMessage = z.infer<typeof priceListGetMessageSchema>;

export const priceListGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type PriceListGetResponse = z.infer<typeof priceListGetResponseSchema>;

export const priceListsListMessageSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    includeInactive: z.boolean().default(false),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type PriceListsListMessage = z.infer<typeof priceListsListMessageSchema>;

export const priceListsListResponseSchema = z
  .object({
    ok: z.literal(true),
    priceLists: z.array(priceListSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type PriceListsListResponse = z.infer<
  typeof priceListsListResponseSchema
>;

/**
 * Sets or replaces the price of one (item, currency, minQty) on a list; the
 * inventory SKU and name are resolved by the service, never sent by the
 * caller.
 */
export const priceListItemUpsertMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    items: z.array(priceListItemInputSchema).min(1).max(200),
  })
  .strict();

export type PriceListItemUpsertMessage = z.infer<
  typeof priceListItemUpsertMessageSchema
>;

export const priceListItemUpsertResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'unknown_item', 'archived_item']),
    })
    .strict(),
]);

export type PriceListItemUpsertResponse = z.infer<
  typeof priceListItemUpsertResponseSchema
>;

/** Removes one tier; `minQty` defaults to the base tier of 1. */
export const priceListItemRemoveMessageSchema = z
  .object({
    actor: actorField,
    priceListId: z.uuid(),
    itemId: z.uuid(),
    currency: salesCurrencySchema,
    minQty: quantitySchema.default('1'),
  })
  .strict();

export type PriceListItemRemoveMessage = z.infer<
  typeof priceListItemRemoveMessageSchema
>;

export const priceListItemRemoveResponseSchema = z.union([
  z.object({ ok: z.literal(true), priceList: priceListDetailSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'item_not_found']),
    })
    .strict(),
]);

export type PriceListItemRemoveResponse = z.infer<
  typeof priceListItemRemoveResponseSchema
>;

/* ─── parsers ─────────────────────────────────────────────────────────────── */

export function parseCustomerCreateMessage(
  value: unknown,
): CustomerCreateMessage {
  return customerCreateMessageSchema.parse(value);
}

export function parseCustomerUpdateMessage(
  value: unknown,
): CustomerUpdateMessage {
  return customerUpdateMessageSchema.parse(value);
}

export function parseCustomerGetMessage(value: unknown): CustomerGetMessage {
  return customerGetMessageSchema.parse(value);
}

export function parseCustomersListMessage(
  value: unknown,
): CustomersListMessage {
  return customersListMessageSchema.parse(value);
}

export function parseCustomerApproveMessage(
  value: unknown,
): CustomerApproveMessage {
  return customerApproveMessageSchema.parse(value);
}

export function parseCustomerMergeMessage(
  value: unknown,
): CustomerMergeMessage {
  return customerMergeMessageSchema.parse(value);
}

export function parsePriceListCreateMessage(
  value: unknown,
): PriceListCreateMessage {
  return priceListCreateMessageSchema.parse(value);
}

export function parsePriceListUpdateMessage(
  value: unknown,
): PriceListUpdateMessage {
  return priceListUpdateMessageSchema.parse(value);
}

export function parsePriceListGetMessage(
  value: unknown,
): PriceListGetMessage {
  return priceListGetMessageSchema.parse(value);
}

export function parsePriceListsListMessage(
  value: unknown,
): PriceListsListMessage {
  return priceListsListMessageSchema.parse(value);
}

export function parsePriceListItemUpsertMessage(
  value: unknown,
): PriceListItemUpsertMessage {
  return priceListItemUpsertMessageSchema.parse(value);
}

export function parsePriceListItemRemoveMessage(
  value: unknown,
): PriceListItemRemoveMessage {
  return priceListItemRemoveMessageSchema.parse(value);
}

/* ─── orders ──────────────────────────────────────────────────────────────── */

export const orderStatusSchema = z.enum([
  'DRAFT',
  'REQUESTED',
  'CONFIRMED',
  'PARTIALLY_INVOICED',
  'INVOICED',
  'CANCELLED',
  'REJECTED',
]);
export type ContractOrderStatus = z.infer<typeof orderStatusSchema>;

export const orderSourceSchema = z.enum(['STAFF', 'CUSTOMER_APP']);
export type ContractOrderSource = z.infer<typeof orderSourceSchema>;

export const orderSyncStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPLIED',
  'FAILED',
]);
export type ContractOrderSyncStatus = z.infer<
  typeof orderSyncStatusSchema
>;

export const deliveryMethodSchema = z.enum(['PICKUP', 'DELIVERY']);
export type ContractDeliveryMethod = z.infer<typeof deliveryMethodSchema>;

/**
 * A calendar day (02-conventions.md: business dates travel as `YYYY-MM-DD`).
 * `z.iso.date()` checks the day EXISTS — a shape-only regex would let
 * `2026-02-31` through, and `new Date('2026-02-31T00:00:00Z')` silently
 * becomes 3 March, filing the order under a day nobody chose.
 */
const businessDateSchema = z.iso.date();

/** dec(18,6) on the wire: exchange rates, strictly positive. */
const fxRateSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a rate with at most six decimals')
  .refine((value) => Number(value) > 0, 'must be greater than zero');

/**
 * One order line. `unitPrice` is the manual price: the gateway checks
 * `sales:override-price` before sending it, and the service otherwise prices
 * the line from the customer's list (or the default one).
 */
export const orderLineInputSchema = z
  .object({
    itemId: z.uuid(),
    quantity: quantitySchema,
    unitPrice: priceSchema.optional(),
    discountAmount: amountSchema.optional(),
  })
  .strict();

export type OrderLineInput = z.infer<typeof orderLineInputSchema>;

export const orderLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    lineNo: z.int().min(1),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    quantity: z.string(),
    unitPrice: z.string(),
    discountAmount: z.string(),
    lineTotal: z.string(),
    invoicedQty: z.string(),
  })
  .strict();

export type OrderLineSnapshot = z.infer<typeof orderLineSnapshotSchema>;

export const orderSnapshotSchema = z
  .object({
    orderId: z.uuid(),
    orderNo: z.string().min(1).max(30),
    customerId: z.uuid(),
    status: orderStatusSchema,
    source: orderSourceSchema,
    reservationStatus: orderSyncStatusSchema,
    currency: z.string().length(3),
    fxRate: z.string(),
    orderDate: z.string(),
    requestedDeliveryDate: z.string().nullable(),
    deliveryMethod: deliveryMethodSchema,
    deliveryAddress: z.string().nullable(),
    deliveryContactName: z.string().max(120).nullable(),
    deliveryContactPhone: z.string().max(20).nullable(),
    deliveryFee: z.string(),
    subtotal: z.string(),
    discountAmount: z.string(),
    taxAmount: z.string(),
    total: z.string(),
    totalBase: z.string(),
    customerNote: z.string().nullable(),
    internalNote: z.string().nullable(),
    rejectReason: z.string().nullable(),
    version: z.int().min(1),
    lines: z.array(orderLineSnapshotSchema),
  })
  .strict();

export type OrderSnapshot = z.infer<typeof orderSnapshotSchema>;

export const orderCreateMessageSchema = z
  .object({
    actor: actorField,
    /** A CUSTOMER_APP order starts REQUESTED; a staff one starts DRAFT. */
    source: orderSourceSchema,
    customerId: z.uuid(),
    currency: salesCurrencySchema,
    /** Required (and > 0) when the currency is not the base one. */
    fxRate: fxRateSchema.optional(),
    /** Defaults to today (UTC) — the gateway sends the factory day. */
    orderDate: businessDateSchema.optional(),
    requestedDeliveryDate: businessDateSchema.optional(),
    deliveryMethod: deliveryMethodSchema,
    deliveryAddress: z.string().trim().max(4_000).optional(),
    deliveryContactName: z.string().trim().min(1).max(120).optional(),
    deliveryContactPhone: z.string().trim().min(6).max(20).optional(),
    deliveryFee: amountSchema.optional(),
    discountAmount: amountSchema.optional(),
    taxAmount: amountSchema.optional(),
    customerNote: z.string().trim().max(4_000).optional(),
    internalNote: z.string().trim().max(4_000).optional(),
    lines: z.array(orderLineInputSchema).min(1).max(100),
  })
  .strict();

export type OrderCreateMessage = z.infer<typeof orderCreateMessageSchema>;

export const orderCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'unknown_customer',
        'customer_inactive',
        'unknown_item',
        'archived_item',
        'unsupported_currency',
        'missing_fx_rate',
        'no_price',
        'invalid_line',
      ]),
    })
    .strict(),
]);

export type OrderCreateResponse = z.infer<typeof orderCreateResponseSchema>;

/** When `customerId` is present it is a hard scope: a foreign order is
 * `not_found`, never another customer's document (the gateway sets it from
 * the session for a CUSTOMER caller, M4.11). */
export const orderGetMessageSchema = z
  .object({ orderId: z.uuid(), customerId: z.uuid().optional() })
  .strict();

export type OrderGetMessage = z.infer<typeof orderGetMessageSchema>;

export const orderGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type OrderGetResponse = z.infer<typeof orderGetResponseSchema>;

export const ordersListMessageSchema = z
  .object({
    customerId: z.uuid().optional(),
    status: orderStatusSchema.optional(),
    source: orderSourceSchema.optional(),
    /** Matches the order number or the customer note. */
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type OrdersListMessage = z.infer<typeof ordersListMessageSchema>;

export const ordersListResponseSchema = z
  .object({
    ok: z.literal(true),
    orders: z.array(orderSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type OrdersListResponse = z.infer<typeof ordersListResponseSchema>;

export const orderConfirmMessageSchema = z
  .object({ actor: actorField, orderId: z.uuid() })
  .strict();

export type OrderConfirmMessage = z.infer<typeof orderConfirmMessageSchema>;

export const orderConfirmResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_confirmable',
        'customer_inactive',
        'empty_order',
      ]),
    })
    .strict(),
]);

export type OrderConfirmResponse = z.infer<typeof orderConfirmResponseSchema>;

export const orderCancelMessageSchema = z
  .object({
    actor: actorField,
    orderId: z.uuid(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type OrderCancelMessage = z.infer<typeof orderCancelMessageSchema>;

export const orderCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_cancellable']),
    })
    .strict(),
]);

export type OrderCancelResponse = z.infer<typeof orderCancelResponseSchema>;

export const orderRejectMessageSchema = z
  .object({
    actor: actorField,
    orderId: z.uuid(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export type OrderRejectMessage = z.infer<typeof orderRejectMessageSchema>;

export const orderRejectResponseSchema = z.union([
  z.object({ ok: z.literal(true), order: orderSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_rejectable']),
    })
    .strict(),
]);

export type OrderRejectResponse = z.infer<typeof orderRejectResponseSchema>;

export function parseOrderCreateMessage(value: unknown): OrderCreateMessage {
  return orderCreateMessageSchema.parse(value);
}

export function parseOrderGetMessage(value: unknown): OrderGetMessage {
  return orderGetMessageSchema.parse(value);
}

export function parseOrdersListMessage(value: unknown): OrdersListMessage {
  return ordersListMessageSchema.parse(value);
}

export function parseOrderConfirmMessage(value: unknown): OrderConfirmMessage {
  return orderConfirmMessageSchema.parse(value);
}

export function parseOrderCancelMessage(value: unknown): OrderCancelMessage {
  return orderCancelMessageSchema.parse(value);
}

export function parseOrderRejectMessage(value: unknown): OrderRejectMessage {
  return orderRejectMessageSchema.parse(value);
}
