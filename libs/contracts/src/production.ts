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

/* ─── production runs (M3.3) ────────────────────────────────────────────────
 *
 * A run consumes materials from its outputs' recipes and yields the products
 * (07-production.md, flow 3 of 13-flows.md). Its life is PLANNED ->
 * IN_PROGRESS -> COMPLETED, or PLANNED/IN_PROGRESS -> CANCELLED; REVERSED is
 * reached from COMPLETED in M3.5.
 *
 * The service derives everything it can from the recipes: `plannedQty` per
 * material (recipe x (good + reject), waste included) and
 * `allocationWeight` per output (rule 1). The operator edits `actualQty` and
 * the good/rejected quantities; nothing derived is accepted from the caller.
 *
 * Completing writes `production.run.completed.v1` into the outbox in the SAME
 * transaction that flips the status and sets `inventoryStatus = PENDING`.
 *
 * Numbers travel as decimal strings (02-conventions.md).
 */

export const PRODUCTION_RUNS_CREATE_RPC = 'production.runs.create';
export const PRODUCTION_RUNS_UPDATE_RPC = 'production.runs.update';
export const PRODUCTION_RUNS_START_RPC = 'production.runs.start';
export const PRODUCTION_RUNS_COMPLETE_RPC = 'production.runs.complete';
export const PRODUCTION_RUNS_CANCEL_RPC = 'production.runs.cancel';
export const PRODUCTION_RUNS_GET_RPC = 'production.runs.get';
export const PRODUCTION_RUNS_LIST_RPC = 'production.runs.list';

/** `production_runs.status` (07-production.md). */
export const runStatusSchema = z.enum([
  'PLANNED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'REVERSED',
]);
export type ContractRunStatus = z.infer<typeof runStatusSchema>;

/** `production_runs.inventoryStatus` (the shared SyncStatus). */
export const runSyncStatusSchema = z.enum([
  'NOT_REQUIRED',
  'PENDING',
  'APPLIED',
  'FAILED',
]);
export type ContractRunSyncStatus = z.infer<typeof runSyncStatusSchema>;

/** Positive dec(18,3): what an output yielded. 0 good is legal (all rejected). */
const runQuantitySchema = z
  .string()
  .regex(
    /^\d{1,15}(\.\d{1,3})?$/,
    'must be a non-negative decimal with at most 3 fraction digits',
  );

/** One product of the run, planned from a recipe. */
export const runOutputInputSchema = z
  .object({
    /** The recipe version the output is made from. */
    bomId: z.uuid(),
    goodQty: runQuantitySchema,
    /** Omitted = nothing was rejected. */
    rejectQty: runQuantitySchema.optional(),
  })
  .strict();

export type RunOutputInput = z.infer<typeof runOutputInputSchema>;

/** The operator's consumption for one material; absent = the plan. */
export const runMaterialInputSchema = z
  .object({ materialItemId: z.uuid(), actualQty: runQuantitySchema })
  .strict();

export type RunMaterialInput = z.infer<typeof runMaterialInputSchema>;

export const runOutputSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    lineNo: z.number().int().min(1),
    itemId: z.uuid(),
    itemSku: z.string().min(1).max(40),
    itemName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    bomId: z.uuid().nullable(),
    goodQty: z.string(),
    rejectQty: z.string(),
    allocationWeight: z.string().nullable(),
    unitCostBase: z.string().nullable(),
    totalCostBase: z.string().nullable(),
  })
  .strict();

export type RunOutputSnapshot = z.infer<typeof runOutputSnapshotSchema>;

export const runMaterialSnapshotSchema = z
  .object({
    lineId: z.uuid(),
    materialItemId: z.uuid(),
    materialSku: z.string().min(1).max(40),
    materialName: z.string().min(1).max(160),
    unitCode: z.string().min(1).max(10),
    /** Recipe x (good + reject), waste included; the waste report's base. */
    plannedQty: z.string().nullable(),
    actualQty: z.string(),
    unitCostBase: z.string().nullable(),
    totalCostBase: z.string().nullable(),
  })
  .strict();

export type RunMaterialSnapshot = z.infer<typeof runMaterialSnapshotSchema>;

export const runSnapshotSchema = z
  .object({
    runId: z.uuid(),
    runNo: z.string().min(1).max(30),
    status: runStatusSchema,
    inventoryStatus: runSyncStatusSchema,
    inventoryError: z.string().nullable(),
    equipmentId: z.uuid().nullable(),
    shift: z.string().max(20).nullable(),
    plannedDate: z.string().nullable(),
    businessDate: z.string().nullable(),
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    salesOrderId: z.uuid().nullable(),
    materialCostBase: z.string().nullable(),
    extraCostBase: z.string(),
    totalCostBase: z.string().nullable(),
    note: z.string().nullable(),
    version: z.number().int().min(1),
    cancelledAt: z.string().nullable(),
    cancelledBy: z.uuid().nullable(),
    cancelReason: z.string().nullable(),
    outputs: z.array(runOutputSnapshotSchema),
    materials: z.array(runMaterialSnapshotSchema),
  })
  .strict();

export type RunSnapshot = z.infer<typeof runSnapshotSchema>;

/** The refusals a run entry can carry. */
export const runFailureReasonSchema = z.enum([
  'not_found',
  'not_editable',
  'not_planned',
  'not_completable',
  'not_cancellable',
  'recipe_not_found',
  'recipe_not_active',
  'duplicate_output',
  'unknown_item',
  'unknown_material',
  'invalid_quantity',
  'version_conflict',
]);
export type RunFailureReason = z.infer<typeof runFailureReasonSchema>;

export const runCreateMessageSchema = z
  .object({
    actor: actorField,
    equipmentId: z.uuid().optional(),
    shift: z.string().trim().min(1).max(20).optional(),
    plannedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    /** Defaults to today: a run is usually entered the day it is made. */
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    salesOrderId: z.uuid().optional(),
    note: z.string().trim().max(4_000).optional(),
    outputs: z.array(runOutputInputSchema).min(1).max(50),
    /** Actual consumption; omitted = the planned quantity. */
    materials: z.array(runMaterialInputSchema).max(500).optional(),
  })
  .strict();

export type RunCreateMessage = z.infer<typeof runCreateMessageSchema>;

export const runCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: runFailureReasonSchema,
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type RunCreateResponse = z.infer<typeof runCreateResponseSchema>;

/**
 * Editing a run: header fields, the outputs (re-planned from their recipes)
 * and the materials' actual quantities. Only PLANNED and IN_PROGRESS runs are
 * editable — a completed run is history (the M3.3 verify item).
 */
export const runUpdateMessageSchema = z
  .object({
    actor: actorField,
    runId: z.uuid(),
    equipmentId: z.uuid().nullable().optional(),
    shift: z.string().trim().min(1).max(20).nullable().optional(),
    plannedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    note: z.string().trim().max(4_000).nullable().optional(),
    /** Replaces the run's outputs wholesale (and re-plans the materials). */
    outputs: z.array(runOutputInputSchema).min(1).max(50).optional(),
    /** Actual consumption, applied after the (re)plan. */
    materials: z.array(runMaterialInputSchema).max(500).optional(),
    /** Optimistic lock: refuse when the run moved since it was read. */
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type RunUpdateMessage = z.infer<typeof runUpdateMessageSchema>;

export const runUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: runFailureReasonSchema,
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type RunUpdateResponse = z.infer<typeof runUpdateResponseSchema>;

export const runStartMessageSchema = z
  .object({ actor: actorField, runId: z.uuid() })
  .strict();

export type RunStartMessage = z.infer<typeof runStartMessageSchema>;

export const runStartResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_planned']),
    })
    .strict(),
]);

export type RunStartResponse = z.infer<typeof runStartResponseSchema>;

/**
 * Completion: requires an actual quantity for every material (the plan
 * prefills them) and a positive yielded quantity for every output. It writes
 * `production.run.completed.v1` and `inventoryStatus = PENDING` in one
 * transaction.
 */
export const runCompleteMessageSchema = z
  .object({
    actor: actorField,
    runId: z.uuid(),
    /** The day the run was made; defaults to the run's businessDate. */
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type RunCompleteMessage = z.infer<typeof runCompleteMessageSchema>;

export const runCompleteResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_completable',
        'version_conflict',
        'invalid_quantity',
      ]),
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type RunCompleteResponse = z.infer<typeof runCompleteResponseSchema>;

export const runCancelMessageSchema = z
  .object({
    actor: actorField,
    runId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type RunCancelMessage = z.infer<typeof runCancelMessageSchema>;

export const runCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_cancellable']),
    })
    .strict(),
]);

export type RunCancelResponse = z.infer<typeof runCancelResponseSchema>;

export const runGetMessageSchema = z.object({ runId: z.uuid() }).strict();

export type RunGetMessage = z.infer<typeof runGetMessageSchema>;

export const runGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);

export type RunGetResponse = z.infer<typeof runGetResponseSchema>;

export const runsListMessageSchema = z
  .object({
    status: runStatusSchema.optional(),
    inventoryStatus: runSyncStatusSchema.optional(),
    equipmentId: z.uuid().optional(),
    /** Inclusive `businessDate` bounds. */
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type RunsListMessage = z.infer<typeof runsListMessageSchema>;

export const runsListResponseSchema = z
  .object({
    ok: z.literal(true),
    runs: z.array(runSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type RunsListResponse = z.infer<typeof runsListResponseSchema>;

export function parseRunCreateMessage(value: unknown): RunCreateMessage {
  return runCreateMessageSchema.parse(value);
}

export function parseRunUpdateMessage(value: unknown): RunUpdateMessage {
  return runUpdateMessageSchema.parse(value);
}

export function parseRunStartMessage(value: unknown): RunStartMessage {
  return runStartMessageSchema.parse(value);
}

export function parseRunCompleteMessage(value: unknown): RunCompleteMessage {
  return runCompleteMessageSchema.parse(value);
}

export function parseRunCancelMessage(value: unknown): RunCancelMessage {
  return runCancelMessageSchema.parse(value);
}

export function parseRunGetMessage(value: unknown): RunGetMessage {
  return runGetMessageSchema.parse(value);
}

export function parseRunsListMessage(value: unknown): RunsListMessage {
  return runsListMessageSchema.parse(value);
}

/* ─── run replies, re-send and reversal (M3.5) ──────────────────────────────
 *
 * Rule 3: a rejected run stays COMPLETED with `inventoryStatus = FAILED`
 * until the cause is fixed and the event is re-sent. The re-send publishes the
 * SAME run under a new event id; inventory's movement keys
 * (`PRODUCTION_RUN:{runId}:{itemId}:{seq}`) make the movements it already
 * applied no-ops, so only the missing part is applied.
 *
 * Rule 4: a completed run becomes REVERSED, which publishes
 * `production.run.reversed.v1`; inventory answers with reversing movements
 * carrying `reversalOfId`.
 */

export const PRODUCTION_RUNS_RESEND_RPC = 'production.runs.resend';
export const PRODUCTION_RUNS_REVERSE_RPC = 'production.runs.reverse';

export const runResendMessageSchema = z
  .object({ actor: actorField, runId: z.uuid() })
  .strict();

export type RunResendMessage = z.infer<typeof runResendMessageSchema>;

export const runResendResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_resendable']),
    })
    .strict(),
]);

export type RunResendResponse = z.infer<typeof runResendResponseSchema>;

export const runReverseMessageSchema = z
  .object({
    actor: actorField,
    runId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type RunReverseMessage = z.infer<typeof runReverseMessageSchema>;

export const runReverseResponseSchema = z.union([
  z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_reversible']),
    })
    .strict(),
]);

export type RunReverseResponse = z.infer<typeof runReverseResponseSchema>;

export function parseRunResendMessage(value: unknown): RunResendMessage {
  return runResendMessageSchema.parse(value);
}

export function parseRunReverseMessage(value: unknown): RunReverseMessage {
  return runReverseMessageSchema.parse(value);
}

/* ─── fuel usage logs (M3.6) ────────────────────────────────────────────────
 *
 * Fuel belongs to the EQUIPMENT, not to a run: the generator serves the whole
 * plant, so `runId` is optional and reports distribute the cost over the
 * period (07-production.md). The snapshot of the fuel item comes from
 * inventory at entry time, and the cost comes back from inventory after it
 * consumed the fuel at the current average.
 */

export const PRODUCTION_FUEL_CREATE_RPC = 'production.fuel-usage.create';
export const PRODUCTION_FUEL_VOID_RPC = 'production.fuel-usage.void';
export const PRODUCTION_FUEL_GET_RPC = 'production.fuel-usage.get';
export const PRODUCTION_FUEL_LIST_RPC = 'production.fuel-usage.list';

/** `fuel_usage_logs.status`: a confirmed log can be voided, never edited. */
export const fuelLogStatusSchema = z.enum(['CONFIRMED', 'VOIDED']);
export type ContractFuelLogStatus = z.infer<typeof fuelLogStatusSchema>;

export const fuelLogSnapshotSchema = z
  .object({
    usageId: z.uuid(),
    equipmentId: z.uuid(),
    equipmentCode: z.string().nullable(),
    fuelItemId: z.uuid(),
    fuelSku: z.string(),
    fuelName: z.string(),
    unitCode: z.string(),
    quantity: z.string(),
    businessDate: z.string(),
    runId: z.uuid().nullable(),
    hoursRun: z.string().nullable(),
    status: fuelLogStatusSchema,
    inventoryStatus: runSyncStatusSchema,
    unitCostBase: z.string().nullable(),
    totalCostBase: z.string().nullable(),
    note: z.string().nullable(),
    voidedAt: z.string().nullable(),
    voidedBy: z.uuid().nullable(),
    voidReason: z.string().nullable(),
  })
  .strict();

export type FuelLogSnapshot = z.infer<typeof fuelLogSnapshotSchema>;

export const fuelCreateMessageSchema = z
  .object({
    actor: actorField,
    equipmentId: z.uuid(),
    fuelItemId: z.uuid(),
    quantity: z
      .string()
      .regex(
        /^\d{1,15}(\.\d{1,3})?$/,
        'must be a non-negative decimal with at most 3 fraction digits',
      ),
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** Optional link to the run the fuel was burnt for. */
    runId: z.uuid().optional(),
    hoursRun: z
      .string()
      .regex(/^\d{1,4}(\.\d{1,2})?$/, 'must be a decimal with at most 2 digits')
      .optional(),
    note: z.string().trim().max(4_000).optional(),
  })
  .strict();

export type FuelCreateMessage = z.infer<typeof fuelCreateMessageSchema>;

export const fuelCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'equipment_not_found',
        'fuel_item_not_found',
        'run_not_found',
        'invalid_quantity',
      ]),
      itemIds: z.array(z.uuid()).optional(),
    })
    .strict(),
]);

export type FuelCreateResponse = z.infer<typeof fuelCreateResponseSchema>;

export const fuelVoidMessageSchema = z
  .object({
    actor: actorField,
    usageId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export type FuelVoidMessage = z.infer<typeof fuelVoidMessageSchema>;

export const fuelVoidResponseSchema = z.union([
  z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_voidable']),
    })
    .strict(),
]);

export type FuelVoidResponse = z.infer<typeof fuelVoidResponseSchema>;

export const fuelGetMessageSchema = z.object({ usageId: z.uuid() }).strict();
export type FuelGetMessage = z.infer<typeof fuelGetMessageSchema>;

export const fuelGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('not_found') }).strict(),
]);
export type FuelGetResponse = z.infer<typeof fuelGetResponseSchema>;

export const fuelLogsListMessageSchema = z
  .object({
    equipmentId: z.uuid().optional(),
    runId: z.uuid().optional(),
    status: fuelLogStatusSchema.optional(),
    inventoryStatus: runSyncStatusSchema.optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type FuelLogsListMessage = z.infer<typeof fuelLogsListMessageSchema>;

export const fuelLogsListResponseSchema = z
  .object({
    ok: z.literal(true),
    logs: z.array(fuelLogSnapshotSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();

export type FuelLogsListResponse = z.infer<
  typeof fuelLogsListResponseSchema
>;

export function parseFuelCreateMessage(value: unknown): FuelCreateMessage {
  return fuelCreateMessageSchema.parse(value);
}

export function parseFuelVoidMessage(value: unknown): FuelVoidMessage {
  return fuelVoidMessageSchema.parse(value);
}

export function parseFuelGetMessage(value: unknown): FuelGetMessage {
  return fuelGetMessageSchema.parse(value);
}

export function parseFuelLogsListMessage(value: unknown): FuelLogsListMessage {
  return fuelLogsListMessageSchema.parse(value);
}

/* ─── reports (M3.7) ────────────────────────────────────────────────────────
 *
 * Three read-only reports over a business-date period (07-production.md):
 * material waste (what each run consumed against its plan), production per
 * item (good and rejected), and fuel use per equipment. They read the
 * COMPLETED runs and the CONFIRMED logs: a reversed run and a voided log
 * describe production that was undone, and counting them would inflate the
 * period.
 */

export const PRODUCTION_REPORTS_WASTE_RPC = 'production.reports.waste';
export const PRODUCTION_REPORTS_OUTPUT_RPC = 'production.reports.output';
export const PRODUCTION_REPORTS_FUEL_RPC = 'production.reports.fuel';

export const productionReportPeriodSchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    equipmentId: z.uuid().optional(),
  })
  .strict();

export const productionWasteReportMessageSchema = productionReportPeriodSchema
  .extend({ itemId: z.uuid().optional() })
  .strict();
export type ProductionWasteReportMessage = z.infer<
  typeof productionWasteReportMessageSchema
>;

export const productionWasteReportResponseSchema = z
  .object({
    ok: z.literal(true),
    from: z.string(),
    to: z.string(),
    rows: z.array(
      z
        .object({
          runId: z.uuid(),
          runNo: z.string(),
          businessDate: z.string().nullable(),
          equipmentId: z.uuid().nullable(),
          materialItemId: z.uuid(),
          materialSku: z.string(),
          materialName: z.string(),
          unitCode: z.string(),
          plannedQty: z.string().nullable(),
          actualQty: z.string(),
          wasteQty: z.string().nullable(),
          /** `wasteQty / plannedQty`, a percentage with 2 decimals. */
          wastePercent: z.string().nullable(),
        })
        .strict(),
    ),
    totals: z
      .object({
        plannedQty: z.string(),
        actualQty: z.string(),
        wasteQty: z.string(),
      })
      .strict(),
  })
  .strict();
export type ProductionWasteReportResponse = z.infer<
  typeof productionWasteReportResponseSchema
>;

export const productionOutputReportMessageSchema = productionReportPeriodSchema;
export type ProductionOutputReportMessage = z.infer<
  typeof productionOutputReportMessageSchema
>;

export const productionOutputReportResponseSchema = z
  .object({
    ok: z.literal(true),
    from: z.string(),
    to: z.string(),
    rows: z.array(
      z
        .object({
          itemId: z.uuid(),
          itemSku: z.string(),
          itemName: z.string(),
          unitCode: z.string(),
          goodQty: z.string(),
          rejectQty: z.string(),
          runs: z.number().int().min(0),
          totalCostBase: z.string(),
        })
        .strict(),
    ),
    totals: z
      .object({ goodQty: z.string(), rejectQty: z.string() })
      .strict(),
  })
  .strict();
export type ProductionOutputReportResponse = z.infer<
  typeof productionOutputReportResponseSchema
>;

export const productionFuelReportMessageSchema = productionReportPeriodSchema;
export type ProductionFuelReportMessage = z.infer<
  typeof productionFuelReportMessageSchema
>;

export const productionFuelReportResponseSchema = z
  .object({
    ok: z.literal(true),
    from: z.string(),
    to: z.string(),
    rows: z.array(
      z
        .object({
          equipmentId: z.uuid(),
          equipmentCode: z.string().nullable(),
          equipmentName: z.string().nullable(),
          fuelItemId: z.uuid(),
          fuelSku: z.string(),
          unitCode: z.string(),
          quantity: z.string(),
          totalCostBase: z.string(),
          logs: z.number().int().min(0),
        })
        .strict(),
    ),
    totals: z
      .object({ quantity: z.string(), totalCostBase: z.string() })
      .strict(),
  })
  .strict();
export type ProductionFuelReportResponse = z.infer<
  typeof productionFuelReportResponseSchema
>;

export function parseProductionWasteReportMessage(
  value: unknown,
): ProductionWasteReportMessage {
  return productionWasteReportMessageSchema.parse(value);
}

export function parseProductionOutputReportMessage(
  value: unknown,
): ProductionOutputReportMessage {
  return productionOutputReportMessageSchema.parse(value);
}

export function parseProductionFuelReportMessage(
  value: unknown,
): ProductionFuelReportMessage {
  return productionFuelReportMessageSchema.parse(value);
}
