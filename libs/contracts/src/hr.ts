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

/** Daily attendance (M5.2): one row per worker per day, or a whole day at once. */
export const HR_ATTENDANCE_RECORD_RPC = 'hr.attendance.record';
export const HR_ATTENDANCE_BULK_RPC = 'hr.attendance.bulk';
export const HR_ATTENDANCE_LIST_RPC = 'hr.attendance.list';

/** Advances, deductions and bonuses (M5.2). */
export const HR_ADJUSTMENTS_CREATE_RPC = 'hr.adjustments.create';
export const HR_ADJUSTMENTS_VOID_RPC = 'hr.adjustments.void';
export const HR_ADJUSTMENTS_LIST_RPC = 'hr.adjustments.list';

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

// ---------------------------------------------------------------------------
// Attendance (M5.2, 09-hr.md `attendance_records`)
// ---------------------------------------------------------------------------

export const attendanceStatusSchema = z.enum([
  'PRESENT',
  'ABSENT',
  'HALF_DAY',
  'PAID_LEAVE',
  'UNPAID_LEAVE',
  'HOLIDAY',
]);
export type AttendanceStatusContract = z.infer<
  typeof attendanceStatusSchema
>;

/** dec(5,2) on the wire: overtime hours. */
export const hrHoursSchema = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,2})?$/, 'must be hours with at most two decimals');

export const attendanceSnapshotSchema = z
  .object({
    attendanceId: z.uuid(),
    workerId: z.uuid(),
    workDate: z.iso.date(),
    status: attendanceStatusSchema,
    overtimeHours: z.string(),
    note: z.string().nullable(),
    recordedBy: z.uuid(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type AttendanceSnapshot = z.infer<typeof attendanceSnapshotSchema>;

/** The day's record for one worker. A second one is `duplicate_record`. */
export const attendanceRecordMessageSchema = z
  .object({
    workerId: z.uuid(),
    workDate: z.iso.date(),
    status: attendanceStatusSchema,
    overtimeHours: hrHoursSchema.optional(),
    note: z.string().max(2_000).optional(),
    actor: actorField,
  })
  .strict();

export type AttendanceRecordMessage = z.infer<
  typeof attendanceRecordMessageSchema
>;

export function parseAttendanceRecordMessage(
  value: unknown,
): AttendanceRecordMessage {
  return attendanceRecordMessageSchema.parse(value);
}

export const attendanceRecordResponseSchema = z.union([
  z.object({ ok: z.literal(true), record: attendanceSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['unknown_worker', 'duplicate_record']),
    })
    .strict(),
]);

export type AttendanceRecordResponse = z.infer<
  typeof attendanceRecordResponseSchema
>;

/**
 * A whole day in one call: the sheet the supervisor fills at the gate. All or
 * nothing — one unknown worker or one row that already exists refuses the day,
 * so a half-recorded day never happens.
 */
export const attendanceBulkMessageSchema = z
  .object({
    workDate: z.iso.date(),
    records: z
      .array(
        z
          .object({
            workerId: z.uuid(),
            status: attendanceStatusSchema,
            overtimeHours: hrHoursSchema.optional(),
            note: z.string().max(2_000).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(500),
    actor: actorField,
  })
  .strict();

export type AttendanceBulkMessage = z.infer<
  typeof attendanceBulkMessageSchema
>;

export function parseAttendanceBulkMessage(
  value: unknown,
): AttendanceBulkMessage {
  return attendanceBulkMessageSchema.parse(value);
}

export const attendanceBulkResponseSchema = z.union([
  z.object({ ok: z.literal(true), recorded: z.int().min(1) }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['unknown_worker', 'duplicate_record']),
    })
    .strict(),
]);

export type AttendanceBulkResponse = z.infer<
  typeof attendanceBulkResponseSchema
>;

export const attendanceListMessageSchema = z
  .object({
    workerId: z.uuid().optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    status: attendanceStatusSchema.optional(),
    limit: z.int().min(1).max(500).default(100),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type AttendanceListMessage = z.infer<
  typeof attendanceListMessageSchema
>;

export function parseAttendanceListMessage(
  value: unknown,
): AttendanceListMessage {
  return attendanceListMessageSchema.parse(value);
}

export const attendanceListResponseSchema = z
  .object({
    ok: z.literal(true),
    records: z.array(attendanceSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type AttendanceListResponse = z.infer<
  typeof attendanceListResponseSchema
>;

// ---------------------------------------------------------------------------
// Wage adjustments (M5.2, 09-hr.md `wage_adjustments`)
// ---------------------------------------------------------------------------

export const wageAdjustmentKindSchema = z.enum([
  'ADVANCE',
  'DEDUCTION',
  'BONUS',
  'OVERTIME_PAY',
]);
export type WageAdjustmentKindContract = z.infer<typeof wageAdjustmentKindSchema>;

export const wageAdjustmentStatusSchema = z.enum(['ACTIVE', 'APPLIED', 'VOIDED']);
export type WageAdjustmentStatusContract = z.infer<
  typeof wageAdjustmentStatusSchema
>;

export const hrPaymentMethodSchema = z.enum(['CASH', 'BANK_TRANSFER', 'OTHER']);

/** dec(18,6) on the wire: base units per one unit of the row's currency. */
/** dec(18,6) on the wire: base units per one unit of the row's currency. */
export const hrFxRateSchema = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a rate with at most six decimals');

export const HR_PAYROLL_PERIODS_CREATE_RPC = 'hr.payroll.periods.create';
export const HR_PAYROLL_PERIODS_CALCULATE_RPC = 'hr.payroll.periods.calculate';
export const HR_PAYROLL_PERIODS_GET_RPC = 'hr.payroll.periods.get';
export const HR_PAYROLL_PERIODS_LIST_RPC = 'hr.payroll.periods.list';
/** Approval needs `payroll:approve`; paying an item needs `payroll:pay`. */
export const HR_PAYROLL_PERIODS_APPROVE_RPC = 'hr.payroll.periods.approve';
export const HR_PAYROLL_PERIODS_CANCEL_RPC = 'hr.payroll.periods.cancel';
export const HR_PAYROLL_ITEMS_PAY_RPC = 'hr.payroll.items.pay';

export const payrollStatusSchema = z.enum([
  'DRAFT',
  'CALCULATED',
  'APPROVED',
  'PAID',
  'CANCELLED',
]);
export const payrollItemStatusSchema = z.enum(['PENDING', 'PAID']);

export const payrollPeriodSnapshotSchema = z
  .object({
    periodId: z.uuid(),
    docNo: z.string(),
    name: z.string(),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    status: payrollStatusSchema,
    /** Approval (`confirmedAt/By` of `<doc>`) — M5.4. */
    confirmedAt: z.iso.datetime({ offset: true }).nullable(),
    paidAt: z.iso.datetime({ offset: true }).nullable(),
    version: z.int(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PayrollPeriodSnapshot = z.infer<
  typeof payrollPeriodSnapshotSchema
>;

/** The calculation's snapshot: changing a formula never alters an old payroll. */
export const payrollItemSnapshotSchema = z
  .object({
    itemId: z.uuid(),
    periodId: z.uuid(),
    workerId: z.uuid(),
    payType: payTypeSchema,
    rate: z.string(),
    currency: z.string(),
    fxRate: z.string(),
    daysWorked: z.string(),
    grossAmount: z.string(),
    overtimeAmount: z.string(),
    bonusAmount: z.string(),
    deductionAmount: z.string(),
    advanceRecovered: z.string(),
    netAmount: z.string(),
    netBase: z.string(),
    status: payrollItemStatusSchema,
  })
  .strict();

export type PayrollItemSnapshot = z.infer<typeof payrollItemSnapshotSchema>;

export const payrollPeriodCreateMessageSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    actor: actorField,
  })
  .strict();

export type PayrollPeriodCreateMessage = z.infer<
  typeof payrollPeriodCreateMessageSchema
>;

export function parsePayrollPeriodCreateMessage(
  value: unknown,
): PayrollPeriodCreateMessage {
  return payrollPeriodCreateMessageSchema.parse(value);
}

export const payrollPeriodCreateResponseSchema = z.union([
  z.object({ ok: z.literal(true), period: payrollPeriodSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['duplicate_period', 'invalid_range']),
    })
    .strict(),
]);

export type PayrollPeriodCreateResponse = z.infer<
  typeof payrollPeriodCreateResponseSchema
>;

/**
 * `fxRates` is base-units-per-one-unit for every currency a worker is paid in;
 * the base currency itself is implicit (1). hr owns no exchange rates — finance
 * does (M5.6) — so the caller supplies the rate the payroll is computed with,
 * the way a document carries its own rate elsewhere in the system.
 */
export const payrollPeriodCalculateMessageSchema = z
  .object({
    periodId: z.uuid(),
    fxRates: z.record(z.string(), hrFxRateSchema).default({}),
    actor: actorField,
  })
  .strict();

export type PayrollPeriodCalculateMessage = z.infer<
  typeof payrollPeriodCalculateMessageSchema
>;

export function parsePayrollPeriodCalculateMessage(
  value: unknown,
): PayrollPeriodCalculateMessage {
  return payrollPeriodCalculateMessageSchema.parse(value);
}

export const payrollPeriodCalculateResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      period: payrollPeriodSnapshotSchema,
      items: z.int().min(0),
      totalNetBase: z.string(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'not_draft',
        'missing_rate',
        'missing_fx_rate',
      ]),
    })
    .strict(),
]);

export type PayrollPeriodCalculateResponse = z.infer<
  typeof payrollPeriodCalculateResponseSchema
>;

export const payrollPeriodGetMessageSchema = z
  .object({ periodId: z.uuid() })
  .strict();

export type PayrollPeriodGetMessage = z.infer<
  typeof payrollPeriodGetMessageSchema
>;

export function parsePayrollPeriodGetMessage(
  value: unknown,
): PayrollPeriodGetMessage {
  return payrollPeriodGetMessageSchema.parse(value);
}

export const payrollPeriodGetResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      period: payrollPeriodSnapshotSchema,
      items: z.array(payrollItemSnapshotSchema),
    })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['not_found']) })
    .strict(),
]);

export type PayrollPeriodGetResponse = z.infer<
  typeof payrollPeriodGetResponseSchema
>;

export const payrollPeriodsListMessageSchema = z
  .object({
    status: payrollStatusSchema.optional(),
    limit: z.int().min(1).max(200).default(50),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type PayrollPeriodsListMessage = z.infer<
  typeof payrollPeriodsListMessageSchema
>;

export function parsePayrollPeriodsListMessage(
  value: unknown,
): PayrollPeriodsListMessage {
  return payrollPeriodsListMessageSchema.parse(value);
}

export const payrollPeriodsListResponseSchema = z
  .object({
    ok: z.literal(true),
    periods: z.array(payrollPeriodSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type PayrollPeriodsListResponse = z.infer<
  typeof payrollPeriodsListResponseSchema
>;

/**
 * CALCULATED → APPROVED (M5.4). Approval is what makes the snapshot final:
 * the items are paid from it, and a period that is not DRAFT can never be
 * recalculated, so no item changes after this call.
 */
export const payrollPeriodApproveMessageSchema = z
  .object({ periodId: z.uuid(), actor: actorField })
  .strict();

export type PayrollPeriodApproveMessage = z.infer<
  typeof payrollPeriodApproveMessageSchema
>;

export function parsePayrollPeriodApproveMessage(
  value: unknown,
): PayrollPeriodApproveMessage {
  return payrollPeriodApproveMessageSchema.parse(value);
}

export const payrollPeriodApproveResponseSchema = z.union([
  z.object({ ok: z.literal(true), period: payrollPeriodSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_calculated']),
    })
    .strict(),
]);

export type PayrollPeriodApproveResponse = z.infer<
  typeof payrollPeriodApproveResponseSchema
>;

/** Cancelling an unpaid period (09-hr.md `payroll_periods`). */
export const payrollPeriodCancelMessageSchema = z
  .object({
    periodId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000),
    actor: actorField,
  })
  .strict();

export type PayrollPeriodCancelMessage = z.infer<
  typeof payrollPeriodCancelMessageSchema
>;

export function parsePayrollPeriodCancelMessage(
  value: unknown,
): PayrollPeriodCancelMessage {
  return payrollPeriodCancelMessageSchema.parse(value);
}

export const payrollPeriodCancelResponseSchema = z.union([
  z.object({ ok: z.literal(true), period: payrollPeriodSnapshotSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'already_cancelled', 'already_paid']),
    })
    .strict(),
]);

export type PayrollPeriodCancelResponse = z.infer<
  typeof payrollPeriodCancelResponseSchema
>;

/**
 * One item, one payment (09-hr.md rule 4). Wages may be paid on different days,
 * so the method, the account and the reference belong to the payment, and each
 * payment publishes `hr.wage.paid.v1` once.
 */
export const payrollItemPayMessageSchema = z
  .object({
    itemId: z.uuid(),
    method: hrPaymentMethodSchema,
    accountId: z.uuid().optional(),
    reference: z.string().trim().min(1).max(80).optional(),
    /** The day the money moved; defaults to today (UTC). */
    businessDate: z.iso.date().optional(),
    note: z.string().max(2_000).optional(),
    actor: actorField,
  })
  .strict();

export type PayrollItemPayMessage = z.infer<
  typeof payrollItemPayMessageSchema
>;

export function parsePayrollItemPayMessage(
  value: unknown,
): PayrollItemPayMessage {
  return payrollItemPayMessageSchema.parse(value);
}

export const payrollItemPayResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      item: payrollItemSnapshotSchema,
      period: payrollPeriodSnapshotSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['not_found', 'not_approved', 'already_paid']),
    })
    .strict(),
]);

export type PayrollItemPayResponse = z.infer<
  typeof payrollItemPayResponseSchema
>;

export const wageAdjustmentSnapshotSchema = z
  .object({
    adjustmentId: z.uuid(),
    workerId: z.uuid(),
    kind: wageAdjustmentKindSchema,
    amount: z.string(),
    currency: z.string(),
    fxRate: z.string(),
    businessDate: z.iso.date(),
    status: wageAdjustmentStatusSchema,
    /** Set once a payroll item applied it (M5.3). */
    payrollItemId: z.uuid().nullable(),
    /** Advances only. */
    method: hrPaymentMethodSchema.nullable(),
    accountId: z.uuid().nullable(),
    reason: z.string().nullable(),
    voidedAt: z.iso.datetime({ offset: true }).nullable(),
    voidedBy: z.uuid().nullable(),
    voidReason: z.string().nullable(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type WageAdjustmentSnapshot = z.infer<
  typeof wageAdjustmentSnapshotSchema
>;

/**
 * An advance is money PAID when recorded (09-hr.md), so it carries how it went
 * out; a deduction, bonus or overtime pay is an amount the payroll applies and
 * carries no method.
 */
export const wageAdjustmentCreateMessageSchema = z
  .object({
    workerId: z.uuid(),
    kind: wageAdjustmentKindSchema,
    amount: hrAmountSchema,
    currency: hrCurrencySchema,
    fxRate: hrFxRateSchema,
    businessDate: z.iso.date(),
    method: hrPaymentMethodSchema.optional(),
    accountId: z.uuid().optional(),
    reason: z.string().max(2_000).optional(),
    actor: actorField,
  })
  .strict();

export type WageAdjustmentCreateMessage = z.infer<
  typeof wageAdjustmentCreateMessageSchema
>;

export function parseWageAdjustmentCreateMessage(
  value: unknown,
): WageAdjustmentCreateMessage {
  return wageAdjustmentCreateMessageSchema.parse(value);
}

export const wageAdjustmentCreateResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), adjustment: wageAdjustmentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['unknown_worker']),
    })
    .strict(),
]);

export type WageAdjustmentCreateResponse = z.infer<
  typeof wageAdjustmentCreateResponseSchema
>;

/**
 * Voiding is refused once a payroll applied the adjustment (`already_applied`),
 * and for an advance a payroll already recovered part of (`partially_recovered`)
 * — that money was withheld from a payslip and cannot be undone by a void.
 */
export const wageAdjustmentVoidMessageSchema = z
  .object({
    adjustmentId: z.uuid(),
    reason: z.string().trim().min(1).max(2_000),
    actor: actorField,
  })
  .strict();

export type WageAdjustmentVoidMessage = z.infer<
  typeof wageAdjustmentVoidMessageSchema
>;

export function parseWageAdjustmentVoidMessage(
  value: unknown,
): WageAdjustmentVoidMessage {
  return wageAdjustmentVoidMessageSchema.parse(value);
}

export const wageAdjustmentVoidResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), adjustment: wageAdjustmentSnapshotSchema })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'not_found',
        'already_voided',
        'already_applied',
        'partially_recovered',
      ]),
    })
    .strict(),
]);

export type WageAdjustmentVoidResponse = z.infer<
  typeof wageAdjustmentVoidResponseSchema
>;

export const wageAdjustmentsListMessageSchema = z
  .object({
    workerId: z.uuid().optional(),
    kind: wageAdjustmentKindSchema.optional(),
    status: wageAdjustmentStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    limit: z.int().min(1).max(500).default(100),
    offset: z.int().min(0).default(0),
  })
  .strict();

export type WageAdjustmentsListMessage = z.infer<
  typeof wageAdjustmentsListMessageSchema
>;

export function parseWageAdjustmentsListMessage(
  value: unknown,
): WageAdjustmentsListMessage {
  return wageAdjustmentsListMessageSchema.parse(value);
}

export const wageAdjustmentsListResponseSchema = z
  .object({
    ok: z.literal(true),
    adjustments: z.array(wageAdjustmentSnapshotSchema),
    total: z.int().min(0),
    limit: z.int().min(1),
    offset: z.int().min(0),
  })
  .strict();

export type WageAdjustmentsListResponse = z.infer<
  typeof wageAdjustmentsListResponseSchema
>;
