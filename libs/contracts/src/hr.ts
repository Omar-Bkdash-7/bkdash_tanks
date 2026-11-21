import { z } from 'zod';

/**
 * The HR master-data RPCs of docs/tasks/m5.md M5.1 (`hr.workers.*`,
 * `hr.workers.rates.*`) over docs/design/09-hr.md. Same conventions as the
 * sales and procurement contracts: the message name IS the queue name,
 * payloads are plain validated objects, every schema is `.strict()`, and a
 * business refusal is `{ ok: false, reason }` rather than a transport error.
 *
 * Permissions: `hr:read` and `hr:write` are JWT claims the gateway checks
 * before a message is sent (M5.4 for the routes); hr has no users table, so the
 * service records the actor on the audit columns and the audit trail and
 * decides nothing about authorization itself.
 */

export const HR_WORKERS_CREATE_RPC = 'hr.workers.create';
export const HR_WORKERS_UPDATE_RPC = 'hr.workers.update';
export const HR_WORKERS_GET_RPC = 'hr.workers.get';
export const HR_WORKERS_LIST_RPC = 'hr.workers.list';

/** Pay history: one row per period, overlapping periods refused (M5.1). */
export const HR_WORKERS_RATES_ADD_RPC = 'hr.workers.rates.add';
export const HR_WORKERS_RATES_LIST_RPC = 'hr.workers.rates.list';

/** The caller, recorded as `createdBy`/`updatedBy` (02-conventions.md). */
const actorField = z.object({ userId: z.uuid() }).strict();

/** `workers.code` — the human handle, unique and never reused. */
const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(
    /^[A-Za-z0-9._-]+$/,
    'must be letters, digits, dot, dash or underscore',
  );

/** ISO 4217 as the design stores it: `CHAR(3)`. */
export const hrCurrencySchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'must be a three-letter ISO 4217 code');

/** dec(18,2) on the wire (a wage or an adjustment). */
export const hrAmountSchema = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'must be an amount with at most two decimals');

export const workerStatusSchema = z.enum(['ACTIVE', 'INACTIVE', 'TERMINATED']);
export type WorkerStatusContract = z.infer<typeof workerStatusSchema>;

/** DAILY = a day rate, MONTHLY = a monthly salary (09-hr.md rules 1 and 2). */
export const payTypeSchema = z.enum(['DAILY', 'MONTHLY']);
export type PayTypeContract = z.infer<typeof payTypeSchema>;

/**
 * A worker as every answer carries it. A worker is a record, not a user: there
 * is no `userId` here, and no cross-service id beyond the paying account later.
 */
export const workerSnapshotSchema = z
  .object({
    workerId: z.uuid(),
    code: z.string(),
    fullName: z.string(),
    phone: z.string().nullable(),
    jobTitle: z.string().nullable(),
    hireDate: z.iso.date().nullable(),
    terminationDate: z.iso.date().nullable(),
    status: workerStatusSchema,
    payType: payTypeSchema,
    payCurrency: z.string(),
    notes: z.string().nullable(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type WorkerSnapshot = z.infer<typeof workerSnapshotSchema>;

export const workerRateSnapshotSchema = z
  .object({
    rateId: z.uuid(),
    workerId: z.uuid(),
    /** Daily wage for DAILY, monthly salary for MONTHLY, as a dec(18,2). */
    rate: z.string(),
    currency: z.string(),
    effectiveFrom: z.iso.date(),
    /** null = still in force. */
    effectiveTo: z.iso.date().nullable(),
    createdBy: z.uuid().nullable(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type WorkerRateSnapshot = z.infer<typeof workerRateSnapshotSchema>;

export const workerCreateMessageSchema = z
  .object({
    code: codeSchema,
    fullName: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(1).max(20).optional(),
    jobTitle: z.string().trim().min(1).max(80).optional(),
    hireDate: z.iso.date().optional(),
    terminationDate: z.iso.date().optional(),
    status: workerStatusSchema.optional(),
    payType: payTypeSchema,
    payCurrency: hrCurrencySchema,
    notes: z.string().max(4_000).optional(),
    actor: actorField,
  })
  .strict();

export type WorkerCreateMessage = z.infer<typeof workerCreateMessageSchema>;

export function parseWorkerCreateMessage(value: unknown): WorkerCreateMessage {
  return workerCreateMessageSchema.parse(value);
}

export const workerCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), worker: workerSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['duplicate_code']),
    })
    .strict(),
]);

export type WorkerCreateResponse = z.infer<typeof workerCreateResponseSchema>;

/**
 * Absent = unchanged (the customer-update convention). `payType` and
 * `payCurrency` are here because they are pay decisions: changing either is
 * written to the audit trail.
 */
export const workerUpdateMessageSchema = z
  .object({
    workerId: z.uuid(),
    fullName: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(1).max(20).nullable().optional(),
    jobTitle: z.string().trim().min(1).max(80).nullable().optional(),
    hireDate: z.iso.date().nullable().optional(),
    terminationDate: z.iso.date().nullable().optional(),
    status: workerStatusSchema.optional(),
    payType: payTypeSchema.optional(),
    payCurrency: hrCurrencySchema.optional(),
    notes: z.string().max(4_000).nullable().optional(),
    actor: actorField,
  })
  .strict();

export type WorkerUpdateMessage = z.infer<typeof workerUpdateMessageSchema>;

export function parseWorkerUpdateMessage(value: unknown): WorkerUpdateMessage {
  return workerUpdateMessageSchema.parse(value);
}

export const workerUpdateResponseSchema = z.union([
  z.object({ ok: z.literal(true), worker: workerSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type WorkerUpdateResponse = z.infer<typeof workerUpdateResponseSchema>;

export const workerGetMessageSchema = z
  .object({ workerId: z.uuid() })
  .strict();

export type WorkerGetMessage = z.infer<typeof workerGetMessageSchema>;

export function parseWorkerGetMessage(value: unknown): WorkerGetMessage {
  return workerGetMessageSchema.parse(value);
}

export const workerGetResponseSchema = z.union([
  z.object({ ok: z.literal(true), worker: workerSnapshotSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type WorkerGetResponse = z.infer<typeof workerGetResponseSchema>;

export const workersListMessageSchema = z
  .object({
    /** Matches the code or the full name. */
    search: z.string().trim().min(1).max(120).optional(),
    status: workerStatusSchema.optional(),
    payType: payTypeSchema.optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type WorkersListMessage = z.infer<typeof workersListMessageSchema>;

export function parseWorkersListMessage(value: unknown): WorkersListMessage {
  return workersListMessageSchema.parse(value);
}

export const workersListResponseSchema = z
  .object({
    ok: z.literal(true),
    workers: z.array(workerSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type WorkersListResponse = z.infer<typeof workersListResponseSchema>;

/**
 * A pay-history row. `effectiveTo` omitted means "still in force"; the service
 * refuses a period that overlaps another one of the same worker
 * (`duplicate_period`) and one that ends before it starts (`invalid_period`).
 */
export const workerRateAddMessageSchema = z
  .object({
    workerId: z.uuid(),
    /** dec(18,2): the day rate or the monthly salary. */
    rate: hrAmountSchema,
    currency: hrCurrencySchema,
    effectiveFrom: z.iso.date(),
    effectiveTo: z.iso.date().optional(),
    actor: actorField,
  })
  .strict();

export type WorkerRateAddMessage = z.infer<typeof workerRateAddMessageSchema>;

export function parseWorkerRateAddMessage(
  value: unknown,
): WorkerRateAddMessage {
  return workerRateAddMessageSchema.parse(value);
}

export const workerRateAddResponseSchema = z.union([
  z.object({ ok: z.literal(true), rate: workerRateSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['unknown_worker', 'duplicate_period', 'invalid_period']),
    })
    .strict(),
]);

export type WorkerRateAddResponse = z.infer<typeof workerRateAddResponseSchema>;

export const workerRatesListMessageSchema = z
  .object({ workerId: z.uuid() })
  .strict();

export type WorkerRatesListMessage = z.infer<
  typeof workerRatesListMessageSchema
>;

export function parseWorkerRatesListMessage(
  value: unknown,
): WorkerRatesListMessage {
  return workerRatesListMessageSchema.parse(value);
}

export const workerRatesListResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** Newest period first. */
      rates: z.array(workerRateSnapshotSchema),
    })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['unknown_worker']) })
    .strict(),
]);

export type WorkerRatesListResponse = z.infer<
  typeof workerRatesListResponseSchema
>;
