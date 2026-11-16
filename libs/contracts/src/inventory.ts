import { z } from 'zod';

/**
 * The inventory RPCs of docs/tasks/m2.md M2.2 and docs/design/12-events.md:
 * item and category management (`inventory.items.create`,
 * `inventory.items.update`, `inventory.items.archive`,
 * `inventory.items.list`, `inventory.categories.create`,
 * `inventory.categories.update`, `inventory.categories.list`) and the
 * catalogue request (`inventory.items.resolve`, consumed by procurement,
 * production and sales when they create a document).
 *
 * Same conventions as the auth contracts: the message name IS the queue name,
 * messages are plain validated payloads (not envelopes), every schema is
 * `.strict()` so an unknown field is a contract violation, and a typed
 * failure (`{ ok: false, reason }`) is a business answer rather than a
 * transport error.
 *
 * Quantities and weights travel as decimal STRINGS (`minStockLevel`,
 * `weightKg`) — JSON numbers are IEEE-754 doubles and the columns are
 * dec(18,3)/dec(10,2); the same rule the rest of the catalog follows.
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const INVENTORY_ITEMS_CREATE_RPC = 'inventory.items.create';
export const INVENTORY_ITEMS_UPDATE_RPC = 'inventory.items.update';
export const INVENTORY_ITEMS_ARCHIVE_RPC = 'inventory.items.archive';
export const INVENTORY_ITEMS_LIST_RPC = 'inventory.items.list';
export const INVENTORY_ITEMS_RESOLVE_RPC = 'inventory.items.resolve';
export const INVENTORY_CATEGORIES_CREATE_RPC = 'inventory.categories.create';
export const INVENTORY_CATEGORIES_UPDATE_RPC = 'inventory.categories.update';
export const INVENTORY_CATEGORIES_LIST_RPC = 'inventory.categories.list';

/** `items.type` (docs/design/05-inventory.md). */
export const itemTypeSchema = z.enum([
  'RAW_MATERIAL',
  'CONSUMABLE',
  'FINISHED_GOOD',
  'TRADED_GOOD',
]);
export type ContractItemType = z.infer<typeof itemTypeSchema>;

/** `tank_specs.shape`. */
export const tankShapeSchema = z.enum([
  'VERTICAL_CYLINDER',
  'HORIZONTAL_CYLINDER',
  'RECTANGULAR',
  'CONICAL',
  'OTHER',
]);
export type ContractTankShape = z.infer<typeof tankShapeSchema>;

/** Who performs the call — recorded as `createdBy`/`updatedBy`, never trusted
 * for authorization inside the service (the gateway guards the route). */
const actorField = z.object({ userId: z.uuid() }).strict();

/** dec(18,3) on the wire: non-negative, at most three fraction digits. */
const quantity3Schema = z
  .string()
  .regex(
    /^\d{1,15}(\.\d{1,3})?$/,
    'must be a non-negative decimal with at most 3 fraction digits',
  );

/** dec(10,2) on the wire: non-negative, at most two fraction digits. */
const weight2Schema = z
  .string()
  .regex(
    /^\d{1,8}(\.\d{1,2})?$/,
    'must be a non-negative decimal with at most 2 fraction digits',
  );

/** `tank_specs` columns other than the item link (1:1 with a FINISHED_GOOD). */
export const tankSpecFieldsSchema = z
  .object({
    capacityLiters: z.number().int().min(1).max(1_000_000),
    shape: tankShapeSchema,
    color: z.string().trim().min(1).max(30),
    /** 1 to 3 walls, per the design (smallint). */
    layers: z.number().int().min(1).max(3).optional(),
    heightMm: z.number().int().min(1).max(100_000).optional(),
    diameterMm: z.number().int().min(1).max(100_000).optional(),
    lengthMm: z.number().int().min(1).max(100_000).optional(),
    widthMm: z.number().int().min(1).max(100_000).optional(),
    weightKg: weight2Schema.optional(),
    warrantyMonths: z.number().int().min(0).max(600).optional(),
  })
  .strict();

export type TankSpecFields = z.infer<typeof tankSpecFieldsSchema>;

/** The catalogue snapshot every consumer receives — `resolve` and the
 * item-management responses share it, so a caller needs one shape. */
export const itemSnapshotSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    barcode: z.string().max(64).nullable(),
    name: z.string().min(1).max(160),
    nameEn: z.string().max(160).nullable(),
    type: itemTypeSchema,
    unitCode: z.string().min(1).max(10),
    unitName: z.string().min(1).max(40),
    allowNegative: z.boolean(),
    minStockLevel: z.string().nullable(),
    groupCode: z.string().max(40).nullable(),
    categoryId: z.uuid().nullable(),
    isActive: z.boolean(),
    version: z.number().int().min(1),
    tankSpec: tankSpecFieldsSchema
      .extend({ itemId: z.uuid() })
      .nullable(),
  })
  .strict();

export type ItemSnapshot = z.infer<typeof itemSnapshotSchema>;

/* ─── items.create ──────────────────────────────────────────────────────────
 *
 * `allowNegative` is omitted on purpose in most calls: the business default
 * of docs/design/05-inventory.md (true for raw materials and consumables,
 * false for finished and traded goods) is derived from `type` by the
 * service, not restated by every caller.
 */
export const itemCreateMessageSchema = z
  .object({
    actor: actorField,
    sku: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore'),
    barcode: z.string().trim().min(1).max(64).optional(),
    type: itemTypeSchema,
    name: z.string().trim().min(1).max(160),
    nameEn: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(4_000).optional(),
    categoryId: z.uuid().optional(),
    unitCode: z.string().trim().min(1).max(10),
    groupCode: z.string().trim().min(1).max(40).optional(),
    minStockLevel: quantity3Schema.optional(),
    allowNegative: z.boolean().optional(),
    imageKey: z.string().trim().min(1).max(200).optional(),
    tankSpec: tankSpecFieldsSchema.optional(),
  })
  .strict()
  .refine(
    (message) => message.type !== 'FINISHED_GOOD' || message.tankSpec !== undefined,
    'a FINISHED_GOOD is a tank: tankSpec is required',
  )
  .refine(
    (message) => message.type === 'FINISHED_GOOD' || message.tankSpec === undefined,
    'tankSpec applies to FINISHED_GOOD items only',
  );

export type ItemCreateMessage = z.infer<typeof itemCreateMessageSchema>;

export const itemCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'duplicate_sku',
        'duplicate_barcode',
        'unknown_unit',
        'unknown_category',
      ]),
    })
    .strict(),
]);

export type ItemCreateResponse = z.infer<typeof itemCreateResponseSchema>;

/* ─── items.update ──────────────────────────────────────────────────────────
 *
 * Every field is optional; absent means unchanged, `null` means cleared.
 * `sku` and `unitCode` are immutable once the item has a movement
 * (docs/design/05-inventory.md) — the service answers `sku_immutable` /
 * `unit_immutable` instead of rewriting history. `type` is not editable:
 * changing an item between a tank and a material would orphan its specs.
 */
export const itemUpdateMessageSchema = z
  .object({
    actor: actorField,
    itemId: z.uuid(),
    /** Optimistic lock: refuse when the row moved since it was read. */
    expectedVersion: z.number().int().min(1).optional(),
    sku: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[A-Za-z0-9._-]+$/, 'must be letters, digits, dot, dash or underscore')
      .optional(),
    barcode: z.string().trim().min(1).max(64).nullable().optional(),
    name: z.string().trim().min(1).max(160).optional(),
    nameEn: z.string().trim().min(1).max(160).nullable().optional(),
    description: z.string().trim().max(4_000).nullable().optional(),
    categoryId: z.uuid().nullable().optional(),
    unitCode: z.string().trim().min(1).max(10).optional(),
    groupCode: z.string().trim().min(1).max(40).nullable().optional(),
    minStockLevel: quantity3Schema.nullable().optional(),
    allowNegative: z.boolean().optional(),
    imageKey: z.string().trim().min(1).max(200).nullable().optional(),
    /** `null` removes the specs (refused for a FINISHED_GOOD). */
    tankSpec: tankSpecFieldsSchema.nullable().optional(),
  })
  .strict();

export type ItemUpdateMessage = z.infer<typeof itemUpdateMessageSchema>;

export const itemUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'sku_immutable',
        'unit_immutable',
        'duplicate_sku',
        'duplicate_barcode',
        'unknown_unit',
        'unknown_category',
        'version_conflict',
        'tank_spec_required',
        'tank_spec_not_allowed',
      ]),
    })
    .strict(),
]);

export type ItemUpdateResponse = z.infer<typeof itemUpdateResponseSchema>;

/* ─── items.archive ─────────────────────────────────────────────────────── */

export const itemArchiveMessageSchema = z
  .object({ actor: actorField, itemId: z.uuid() })
  .strict();

export type ItemArchiveMessage = z.infer<typeof itemArchiveMessageSchema>;

/** Idempotent: archiving an archived item answers `{ ok: true }` without a
 * second event. */
export const itemArchiveResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type ItemArchiveResponse = z.infer<typeof itemArchiveResponseSchema>;

/* ─── items.list ────────────────────────────────────────────────────────── */

/** The filters of the catalogue screen (docs/design/05-inventory.md): type,
 * category, product family, and the tank facets capacity and color. `search`
 * matches the Arabic name, the English name or the SKU through the pg_trgm
 * index. */
export const itemsListMessageSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: itemTypeSchema.optional(),
    categoryId: z.uuid().optional(),
    groupCode: z.string().trim().min(1).max(40).optional(),
    capacityLiters: z.number().int().min(1).max(1_000_000).optional(),
    color: z.string().trim().min(1).max(30).optional(),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type ItemsListMessage = z.infer<typeof itemsListMessageSchema>;

export const itemsListResponseSchema = z
  .object({
    ok: z.literal(true),
    items: z.array(itemSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type ItemsListResponse = z.infer<typeof itemsListResponseSchema>;

/* ─── items.resolve ─────────────────────────────────────────────────────── */

export const itemResolveMessageSchema = z.object({ itemId: z.uuid() }).strict();

export type ItemResolveMessage = z.infer<typeof itemResolveMessageSchema>;

/** `archived` is its own reason so a caller can say "this item was removed"
 * instead of "no such item" (the M2.2 verify item). */
export const itemResolveResponseSchema = z.union([
  z.object({ ok: z.literal(true), item: itemSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'archived']),
    })
    .strict(),
]);

export type ItemResolveResponse = z.infer<typeof itemResolveResponseSchema>;

/* ─── categories ────────────────────────────────────────────────────────── */

export const categorySnapshotSchema = z
  .object({
    categoryId: z.uuid(),
    name: z.string().min(1).max(80),
    nameEn: z.string().max(80).nullable(),
    sortOrder: z.number().int(),
    isActive: z.boolean(),
  })
  .strict();

export type CategorySnapshot = z.infer<typeof categorySnapshotSchema>;

export const categoryCreateMessageSchema = z
  .object({
    actor: actorField,
    name: z.string().trim().min(1).max(80),
    nameEn: z.string().trim().min(1).max(80).optional(),
    sortOrder: z.number().int().min(-1_000).max(1_000).optional(),
  })
  .strict();

export type CategoryCreateMessage = z.infer<typeof categoryCreateMessageSchema>;

export const categoryCreateResponseSchema = z
  .object({ ok: z.literal(true), category: categorySnapshotSchema })
  .strict();

export type CategoryCreateResponse = z.infer<typeof categoryCreateResponseSchema>;

export const categoryUpdateMessageSchema = z
  .object({
    actor: actorField,
    categoryId: z.uuid(),
    name: z.string().trim().min(1).max(80).optional(),
    nameEn: z.string().trim().min(1).max(80).nullable().optional(),
    sortOrder: z.number().int().min(-1_000).max(1_000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export type CategoryUpdateMessage = z.infer<typeof categoryUpdateMessageSchema>;

export const categoryUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), category: categorySnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type CategoryUpdateResponse = z.infer<typeof categoryUpdateResponseSchema>;

export const categoriesListMessageSchema = z
  .object({
    includeInactive: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type CategoriesListMessage = z.infer<typeof categoriesListMessageSchema>;

export const categoriesListResponseSchema = z
  .object({
    ok: z.literal(true),
    categories: z.array(categorySnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type CategoriesListResponse = z.infer<typeof categoriesListResponseSchema>;

/* ─── parsers ───────────────────────────────────────────────────────────── */

export function parseItemCreateMessage(value: unknown): ItemCreateMessage {
  return itemCreateMessageSchema.parse(value);
}

export function parseItemUpdateMessage(value: unknown): ItemUpdateMessage {
  return itemUpdateMessageSchema.parse(value);
}

export function parseItemArchiveMessage(value: unknown): ItemArchiveMessage {
  return itemArchiveMessageSchema.parse(value);
}

export function parseItemsListMessage(value: unknown): ItemsListMessage {
  return itemsListMessageSchema.parse(value);
}

export function parseItemResolveMessage(value: unknown): ItemResolveMessage {
  return itemResolveMessageSchema.parse(value);
}

export function parseCategoryCreateMessage(value: unknown): CategoryCreateMessage {
  return categoryCreateMessageSchema.parse(value);
}

export function parseCategoryUpdateMessage(value: unknown): CategoryUpdateMessage {
  return categoryUpdateMessageSchema.parse(value);
}

export function parseCategoriesListMessage(
  value: unknown,
): CategoriesListMessage {
  return categoriesListMessageSchema.parse(value);
}
