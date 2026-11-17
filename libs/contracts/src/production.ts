import { z } from 'zod';

/**
 * The production RPCs of docs/tasks/m3.md M3.1 (`production.equipment.*`) over
 * docs/design/07-production.md. Same conventions as the procurement and
 * inventory contracts: the message name IS the queue name, payloads are plain
 * validated objects, every schema is `.strict()`, and a business refusal is
 * `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `production:read` and `production:write` are JWT claims the
 * gateway checks before a message is sent (M3.7 adds the routes); production
 * has no users table, so the service records the actor for the audit columns
 * and decides nothing about authorization.
 */

export const PRODUCTION_EQUIPMENT_CREATE_RPC = 'production.equipment.create';
export const PRODUCTION_EQUIPMENT_UPDATE_RPC = 'production.equipment.update';
export const PRODUCTION_EQUIPMENT_GET_RPC = 'production.equipment.get';
export const PRODUCTION_EQUIPMENT_LIST_RPC = 'production.equipment.list';

/** `equipment.type` (07-production.md). */
export const equipmentTypeSchema = z.enum([
  'MACHINE',
  'GENERATOR',
  'MOLD',
  'VEHICLE',
  'OTHER',
]);
export type ContractEquipmentType = z.infer<typeof equipmentTypeSchema>;

/** `equipment.status`: master data is retired, never deleted. */
export const equipmentStatusSchema = z.enum([
  'ACTIVE',
  'MAINTENANCE',
  'RETIRED',
]);
export type ContractEquipmentStatus = z.infer<typeof equipmentStatusSchema>;

/** The caller, recorded as `createdBy`/`updatedBy`. */
const actorField = z.object({ userId: z.uuid() }).strict();

/** `equipment.code`: the business identifier of the machine. */
const equipmentCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore');

export const equipmentSnapshotSchema = z
  .object({
    equipmentId: z.uuid(),
    code: z.string().min(1).max(20),
    name: z.string().min(1).max(120),
    type: equipmentTypeSchema,
    status: equipmentStatusSchema,
    /** Soft reference to the inventory item a generator burns by default. */
    defaultFuelItemId: z.uuid().nullable(),
    notes: z.string().nullable(),
  })
  .strict();

export type EquipmentSnapshot = z.infer<typeof equipmentSnapshotSchema>;

export const equipmentCreateMessageSchema = z
  .object({
    actor: actorField,
    code: equipmentCodeSchema,
    name: z.string().trim().min(1).max(120),
    type: equipmentTypeSchema,
    /** Omitted = ACTIVE; equipment starts usable. */
    status: equipmentStatusSchema.optional(),
    defaultFuelItemId: z.uuid().optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

export type EquipmentCreateMessage = z.infer<
  typeof equipmentCreateMessageSchema
>;

export const equipmentCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.literal('duplicate_code') })
    .strict(),
]);

export type EquipmentCreateResponse = z.infer<
  typeof equipmentCreateResponseSchema
>;

/** Absent = unchanged, `null` = cleared (the item-update convention). */
export const equipmentUpdateMessageSchema = z
  .object({
    actor: actorField,
    equipmentId: z.uuid(),
    code: equipmentCodeSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    type: equipmentTypeSchema.optional(),
    status: equipmentStatusSchema.optional(),
    defaultFuelItemId: z.uuid().nullable().optional(),
    notes: z.string().trim().max(4_000).nullable().optional(),
  })
  .strict();

export type EquipmentUpdateMessage = z.infer<
  typeof equipmentUpdateMessageSchema
>;

export const equipmentUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'duplicate_code']),
    })
    .strict(),
]);

export type EquipmentUpdateResponse = z.infer<
  typeof equipmentUpdateResponseSchema
>;

export const equipmentGetMessageSchema = z
  .object({ equipmentId: z.uuid() })
  .strict();

export type EquipmentGetMessage = z.infer<typeof equipmentGetMessageSchema>;

export const equipmentGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type EquipmentGetResponse = z.infer<typeof equipmentGetResponseSchema>;

export const equipmentListMessageSchema = z
  .object({
    /** Matches the code or the name. */
    search: z.string().trim().min(1).max(120).optional(),
    type: equipmentTypeSchema.optional(),
    status: equipmentStatusSchema.optional(),
    /** RETIRED equipment is hidden unless asked for (the suppliers rule). */
    includeRetired: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type EquipmentListMessage = z.infer<typeof equipmentListMessageSchema>;

export const equipmentListResponseSchema = z
  .object({
    ok: z.literal(true),
    equipment: z.array(equipmentSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type EquipmentListResponse = z.infer<typeof equipmentListResponseSchema>;

export function parseEquipmentCreateMessage(
  value: unknown,
): EquipmentCreateMessage {
  return equipmentCreateMessageSchema.parse(value);
}

export function parseEquipmentUpdateMessage(
  value: unknown,
): EquipmentUpdateMessage {
  return equipmentUpdateMessageSchema.parse(value);
}

export function parseEquipmentGetMessage(value: unknown): EquipmentGetMessage {
  return equipmentGetMessageSchema.parse(value);
}

export function parseEquipmentListMessage(
  value: unknown,
): EquipmentListMessage {
  return equipmentListMessageSchema.parse(value);
}

/* ─── recipes (M3.2) ────────────────────────────────────────────────────────
 *
 * A recipe is a versioned document of docs/design/07-production.md: DRAFT
 * until it is activated, ACTIVE while it is the one the runs use, ARCHIVED
 * once a newer version replaced it. Editing an ACTIVE recipe therefore means
 * creating the next version — old runs keep pointing at the version they
 * used (`production_run_outputs.bomId`).
 *
 * Both the finished product and every material are resolved through
 * `inventory.items.resolve` at entry time and the SKU, name and unit are kept
 * as snapshots, so a later rename never rewrites a recipe. An ARCHIVED item
 * is refused in a new recipe (`archived_item`), not silently accepted as
 * `unknown_item`.
 *
 * At most one recipe per product is ACTIVE — a partial unique index in the
 * migration enforces it below the service.
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const PRODUCTION_BOMS_CREATE_RPC = 'production.boms.create';
export const PRODUCTION_BOMS_UPDATE_RPC = 'production.boms.update';
export const PRODUCTION_BOMS_ACTIVATE_RPC = 'production.boms.activate';
export const PRODUCTION_BOMS_GET_RPC = 'production.boms.get';
export const PRODUCTION_BOMS_LIST_RPC = 'production.boms.list';

/** `boms.status` (07-production.md). */
export const bomStatusSchema = z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']);
export type ContractBomStatus = z.infer<typeof bomStatusSchema>;

/** dec(18,6): how much material one finished unit consumes. */
const quantityPerUnitSchema = z
  .string()
  .regex(
    /^\d{1,12}(\.\d{1,6})?$/,
    'must be a non-negative decimal with at most 6 fraction digits',
  )
  .refine((value) => Number(value) > 0, 'must be greater than zero');

/** dec(5,2): expected waste, a percentage below 100. */
const wastePercentSchema = z
  .string()
  .regex(
    /^\d{1,3}(\.\d{1,2})?$/,
    'must be a non-negative decimal with at most 2 fraction digits',
  )
  .refine((value) => Number(value) < 100, 'must be below 100');

export const bomLineInputSchema = z
  .object({
    materialItemId: z.uuid(),
    quantityPerUnit: quantityPerUnitSchema,
    /** Omitted = no expected waste. */
    wastePercent: wastePercentSchema.optional(),
  })
  .strict();

export type BomLineInput = z.infer<typeof bomLineInputSchema>;

export const bomLineSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    materialItemId: z.uuid(),
    materialSku: z.string().min(1).max(40),
    materialName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    quantityPerUnit: z.string(),
    wastePercent: z.string(),
  })
  .strict();

export type BomLineSnapshot = z.infer<typeof bomLineSnapshotSchema>;

export const bomSnapshotSchema = z
  .object({
    bomId: z.uuid(),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    version: z.number().int().min(1),
    status: bomStatusSchema,
    name: z.string().max(120).nullable(),
    notes: z.string().nullable(),
    activatedAt: z.string().nullable(),
    activatedBy: z.uuid().nullable(),
    lines: z.array(bomLineSnapshotSchema),
  })
  .strict();

export type BomSnapshot = z.infer<typeof bomSnapshotSchema>;

/** The refusals a recipe entry can carry. */
export const bomFailureReasonSchema = z.enum([
  'not_found',
  'not_draft',
  'archived',
  'unknown_item',
  'archived_item',
  'duplicate_material',
]);
export type BomFailureReason = z.infer<typeof bomFailureReasonSchema>;

export const bomCreateMessageSchema = z
  .object({
    actor: actorField,
    /** The finished product. */
    itemId: z.uuid(),
    name: z.string().trim().min(1).max(120).optional(),
    notes: z.string().trim().max(4_000).optional(),
    lines: z.array(bomLineInputSchema).min(1).max(500),
  })
  .strict();

export type BomCreateMessage = z.infer<typeof bomCreateMessageSchema>;

export const bomCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: bomFailureReasonSchema,
      /** The items inventory refused, when the reason is about an item. */
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type BomCreateResponse = z.infer<typeof bomCreateResponseSchema>;

export const bomUpdateMessageSchema = z
  .object({
    actor: actorField,
    bomId: z.uuid(),
    name: z.string().trim().min(1).max(120).nullable().optional(),
    notes: z.string().trim().max(4_000).nullable().optional(),
    /** Replaces the draft's lines wholesale. */
    lines: z.array(bomLineInputSchema).min(1).max(500).optional(),
  })
  .strict();

export type BomUpdateMessage = z.infer<typeof bomUpdateMessageSchema>;

export const bomUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: bomFailureReasonSchema,
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type BomUpdateResponse = z.infer<typeof bomUpdateResponseSchema>;

/**
 * Activation: the previous ACTIVE recipe of the product becomes ARCHIVED and
 * this one becomes ACTIVE, in one transaction. Already ACTIVE is idempotent.
 */
export const bomActivateMessageSchema = z
  .object({ actor: actorField, bomId: z.uuid() })
  .strict();

export type BomActivateMessage = z.infer<typeof bomActivateMessageSchema>;

export const bomActivateResponseSchema = z.union([
  z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'archived']),
    })
    .strict(),
]);

export type BomActivateResponse = z.infer<typeof bomActivateResponseSchema>;

export const bomGetMessageSchema = z.object({ bomId: z.uuid() }).strict();

export type BomGetMessage = z.infer<typeof bomGetMessageSchema>;

export const bomGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type BomGetResponse = z.infer<typeof bomGetResponseSchema>;

/** A product's recipe and all its versions: newest first. */
export const bomsListMessageSchema = z
  .object({
    itemId: z.uuid().optional(),
    status: bomStatusSchema.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type BomsListMessage = z.infer<typeof bomsListMessageSchema>;

export const bomsListResponseSchema = z
  .object({
    ok: z.literal(true),
    boms: z.array(bomSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type BomsListResponse = z.infer<typeof bomsListResponseSchema>;

export function parseBomCreateMessage(value: unknown): BomCreateMessage {
  return bomCreateMessageSchema.parse(value);
}

export function parseBomUpdateMessage(value: unknown): BomUpdateMessage {
  return bomUpdateMessageSchema.parse(value);
}

export function parseBomActivateMessage(value: unknown): BomActivateMessage {
  return bomActivateMessageSchema.parse(value);
}

export function parseBomGetMessage(value: unknown): BomGetMessage {
  return bomGetMessageSchema.parse(value);
}

export function parseBomsListMessage(value: unknown): BomsListMessage {
  return bomsListMessageSchema.parse(value);
}
