import {
  type WorkerCreateMessage,
  type WorkerCreateResponse,
  type WorkerGetMessage,
  type WorkerGetResponse,
  type WorkerRateAddMessage,
  type WorkerRateAddResponse,
  type WorkerRateSnapshot,
  type WorkerRatesListMessage,
  type WorkerRatesListResponse,
  type WorkerSnapshot,
  type WorkerUpdateMessage,
  type WorkerUpdateResponse,
  type WorkersListMessage,
  type WorkersListResponse,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit } from '../audit/audit-trail.js';

/**
 * Workers and their pay history (docs/design/09-hr.md, M5.1).
 *
 * Three rules live here beyond the columns:
 *
 * - the `code` is the human handle, so a duplicate is a typed refusal
 *   (`duplicate_code`) rather than a Prisma error reaching the caller;
 * - rate periods may not overlap per worker. The database owns that rule (the
 *   `worker_rates_no_overlap` exclusion constraint in the migration); this
 *   service ALSO checks it first so an ordinary attempt gets a typed answer
 *   instead of a constraint violation, and translates the constraint's error
 *   for the race the pre-check cannot see;
 * - every pay decision — the initial `payType`/`payCurrency`, a change to
 *   either, and every new rate — is written to `audit_trail` in the same
 *   transaction as the change itself (M5.1 verify item).
 *
 * Authorization is the gateway's (`hr:read`/`hr:write`, M5.4 for the routes);
 * the actor arrives in the message and is recorded on the audit columns and in
 * the audit trail.
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * The exclusion constraint's violation. Prisma does not map every SQLSTATE, so
 * the constraint's own name is checked as well — that is the part of the error
 * that cannot drift.
 */
function isOverlapViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('worker_rates_no_overlap') ||
    message.includes('23P01') ||
    (error as { code?: unknown }).code === '23P01'
  );
}

type WorkerRow = Prisma.WorkerGetPayload<Record<string, never>>;
type WorkerRateRow = Prisma.WorkerRateGetPayload<Record<string, never>>;

/** `date` columns are calendar days: the wire carries `YYYY-MM-DD`. */
function dateOnly(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

function dayValue(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function toWorkerSnapshot(row: WorkerRow): WorkerSnapshot {
  return {
    workerId: row.id,
    code: row.code,
    fullName: row.fullName,
    phone: row.phone,
    jobTitle: row.jobTitle,
    hireDate: dateOnly(row.hireDate),
    terminationDate: dateOnly(row.terminationDate),
    status: row.status,
    payType: row.payType,
    payCurrency: row.payCurrency,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRateSnapshot(row: WorkerRateRow): WorkerRateSnapshot {
  return {
    rateId: row.id,
    workerId: row.workerId,
    rate: row.rate.toString(),
    currency: row.currency,
    effectiveFrom: dateOnly(row.effectiveFrom) as string,
    effectiveTo: dateOnly(row.effectiveTo),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export class WorkersService {
  constructor(private readonly prisma: PrismaService) {}

  async create(message: WorkerCreateMessage): Promise<WorkerCreateResponse> {
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.worker.create({
          data: {
            code: message.code,
            fullName: message.fullName,
            ...(message.phone === undefined ? {} : { phone: message.phone }),
            ...(message.jobTitle === undefined
              ? {}
              : { jobTitle: message.jobTitle }),
            ...(message.hireDate === undefined
              ? {}
              : { hireDate: dayValue(message.hireDate) }),
            ...(message.terminationDate === undefined
              ? {}
              : { terminationDate: dayValue(message.terminationDate) }),
            ...(message.status === undefined ? {} : { status: message.status }),
            payType: message.payType,
            payCurrency: message.payCurrency,
            ...(message.notes === undefined ? {} : { notes: message.notes }),
            createdBy: message.actor.userId,
            updatedBy: message.actor.userId,
          },
        });

        // The pay terms are the sensitive part of a new worker record.
        await recordAudit(tx, {
          entityType: 'Worker',
          entityId: created.id,
          action: 'CREATE',
          changes: {
            payType: [null, created.payType],
            payCurrency: [null, created.payCurrency],
          },
          actorId: message.actor.userId,
        });

        return created;
      });

      return { ok: true, worker: toWorkerSnapshot(row) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async update(message: WorkerUpdateMessage): Promise<WorkerUpdateResponse> {
    const existing = await this.prisma.worker.findUnique({
      where: { id: message.workerId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    // Only the pay terms are audited here; a renamed worker is not a pay
    // change, and 03-common-tables.md limits the trail to sensitive fields.
    const changes: Record<string, [unknown, unknown]> = {};
    if (message.payType !== undefined && message.payType !== existing.payType) {
      changes['payType'] = [existing.payType, message.payType];
    }
    if (
      message.payCurrency !== undefined &&
      message.payCurrency !== existing.payCurrency
    ) {
      changes['payCurrency'] = [existing.payCurrency, message.payCurrency];
    }

    const row = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.worker.update({
        where: { id: message.workerId },
        data: {
          ...(message.fullName === undefined
            ? {}
            : { fullName: message.fullName }),
          ...(message.phone === undefined ? {} : { phone: message.phone }),
          ...(message.jobTitle === undefined
            ? {}
            : { jobTitle: message.jobTitle }),
          ...(message.hireDate === undefined
            ? {}
            : {
                hireDate:
                  message.hireDate === null
                    ? null
                    : dayValue(message.hireDate),
              }),
          ...(message.terminationDate === undefined
            ? {}
            : {
                terminationDate:
                  message.terminationDate === null
                    ? null
                    : dayValue(message.terminationDate),
              }),
          ...(message.status === undefined ? {} : { status: message.status }),
          ...(message.payType === undefined
            ? {}
            : { payType: message.payType }),
          ...(message.payCurrency === undefined
            ? {}
            : { payCurrency: message.payCurrency }),
          ...(message.notes === undefined ? {} : { notes: message.notes }),
          updatedBy: message.actor.userId,
        },
      });

      if (Object.keys(changes).length > 0) {
        await recordAudit(tx, {
          entityType: 'Worker',
          entityId: updated.id,
          action: 'UPDATE',
          changes,
          actorId: message.actor.userId,
        });
      }

      return updated;
    });

    return { ok: true, worker: toWorkerSnapshot(row) };
  }

  async get(message: WorkerGetMessage): Promise<WorkerGetResponse> {
    const row = await this.prisma.worker.findUnique({
      where: { id: message.workerId },
    });
    return row === null
      ? { ok: false, reason: 'not_found' }
      : { ok: true, worker: toWorkerSnapshot(row) };
  }

  async list(message: WorkersListMessage): Promise<WorkersListResponse> {
    const where: Prisma.WorkerWhereInput = {
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.payType === undefined ? {} : { payType: message.payType }),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              { code: { contains: message.search, mode: 'insensitive' } },
              { fullName: { contains: message.search, mode: 'insensitive' } },
            ],
          }),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.worker.findMany({
        where,
        orderBy: [{ status: 'asc' }, { code: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.worker.count({ where }),
    ]);

    return {
      ok: true,
      workers: rows.map(toWorkerSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  async addRate(message: WorkerRateAddMessage): Promise<WorkerRateAddResponse> {
    const worker = await this.prisma.worker.findUnique({
      where: { id: message.workerId },
      select: { id: true },
    });
    if (worker === null) {
      return { ok: false, reason: 'unknown_worker' };
    }
    if (
      message.effectiveTo !== undefined &&
      message.effectiveTo < message.effectiveFrom
    ) {
      return { ok: false, reason: 'invalid_period' };
    }

    const effectiveTo = message.effectiveTo ?? null;
    // The database's rule, asked in advance so the ordinary case answers
    // `duplicate_period` instead of a constraint violation.
    const overlapping = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id
         FROM worker_rates
        WHERE worker_id = $1::uuid
          AND daterange(effective_from,
                        COALESCE(effective_to, 'infinity'::date), '[]')
              && daterange($2::date,
                           COALESCE($3::date, 'infinity'::date), '[]')
        LIMIT 1`,
      message.workerId,
      message.effectiveFrom,
      effectiveTo,
    );
    if (overlapping.length > 0) {
      return { ok: false, reason: 'duplicate_period' };
    }

    // The rate the new period replaces: the latest one that started earlier.
    // Its values go into the audit row as the "old" side.
    const previous = await this.prisma.workerRate.findFirst({
      where: {
        workerId: message.workerId,
        effectiveFrom: { lt: dayValue(message.effectiveFrom) },
      },
      orderBy: { effectiveFrom: 'desc' },
    });

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.workerRate.create({
          data: {
            workerId: message.workerId,
            rate: message.rate,
            currency: message.currency,
            effectiveFrom: dayValue(message.effectiveFrom),
            ...(effectiveTo === null ? {} : { effectiveTo: dayValue(effectiveTo) }),
            createdBy: message.actor.userId,
          },
        });

        await recordAudit(tx, {
          entityType: 'Worker',
          entityId: message.workerId,
          action: 'UPDATE',
          changes: {
            rate: [previous?.rate.toString() ?? null, created.rate.toString()],
            rateCurrency: [previous?.currency ?? null, created.currency],
            rateEffectiveFrom: [
              dateOnly(previous?.effectiveFrom ?? null),
              dateOnly(created.effectiveFrom),
            ],
          },
          actorId: message.actor.userId,
        });

        return created;
      });

      return { ok: true, rate: toRateSnapshot(row) };
    } catch (error) {
      // The pre-check and the insert are two statements: a concurrent add can
      // slip between them, and the constraint is what catches it.
      if (isOverlapViolation(error) || isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_period' };
      }
      throw error;
    }
  }

  async listRates(
    message: WorkerRatesListMessage,
  ): Promise<WorkerRatesListResponse> {
    const worker = await this.prisma.worker.findUnique({
      where: { id: message.workerId },
      select: { id: true },
    });
    if (worker === null) {
      return { ok: false, reason: 'unknown_worker' };
    }

    const rows = await this.prisma.workerRate.findMany({
      where: { workerId: message.workerId },
      orderBy: { effectiveFrom: 'desc' },
    });
    return { ok: true, rates: rows.map(toRateSnapshot) };
  }
}
