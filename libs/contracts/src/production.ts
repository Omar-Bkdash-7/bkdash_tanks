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
