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
