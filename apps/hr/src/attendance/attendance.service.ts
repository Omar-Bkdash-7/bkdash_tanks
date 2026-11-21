import {
  type AttendanceBulkMessage,
  type AttendanceBulkResponse,
  type AttendanceListMessage,
  type AttendanceListResponse,
  type AttendanceRecordMessage,
  type AttendanceRecordResponse,
  type AttendanceSnapshot,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Daily attendance (docs/design/09-hr.md `attendance_records`, M5.2).
 *
 * One row per worker per day — the unique `(worker_id, work_date)` index is the
 * rule, and a second record for the same day is a typed refusal
 * (`duplicate_record`), not a silent overwrite: a day the gate already recorded
 * is a fact, and correcting it is a deliberate act this milestone does not
 * expose.
 *
 * The bulk path writes the supervisor's sheet for a whole day in one
 * transaction: if any worker is unknown or any of the rows already exists,
 * nothing is written, so a day is never half-recorded.
 *
 * `recordedBy` is the actor from the message; authorization is the gateway's
 * (`hr:read`/`hr:write`, M5.4).
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

type AttendanceRow = Prisma.AttendanceRecordGetPayload<Record<string, never>>;

/** `date` columns are calendar days: the wire carries `YYYY-MM-DD`. */
function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dayValue(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function toSnapshot(row: AttendanceRow): AttendanceSnapshot {
  return {
    attendanceId: row.id,
    workerId: row.workerId,
    workDate: dateOnly(row.workDate),
    status: row.status,
    overtimeHours: row.overtimeHours.toString(),
    note: row.note,
    recordedBy: row.recordedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class AttendanceService {
  constructor(private readonly prisma: PrismaService) {}

  private async knownWorkerIds(ids: string[]): Promise<Set<string>> {
    const rows = await this.prisma.worker.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  async record(
    message: AttendanceRecordMessage,
  ): Promise<AttendanceRecordResponse> {
    const known = await this.knownWorkerIds([message.workerId]);
    if (!known.has(message.workerId)) {
      return { ok: false, reason: 'unknown_worker' };
    }

    try {
      const row = await this.prisma.attendanceRecord.create({
        data: {
          workerId: message.workerId,
          workDate: dayValue(message.workDate),
          status: message.status,
          ...(message.overtimeHours === undefined
            ? {}
            : { overtimeHours: message.overtimeHours }),
          ...(message.note === undefined ? {} : { note: message.note }),
          recordedBy: message.actor.userId,
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
        },
      });
      return { ok: true, record: toSnapshot(row) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_record' };
      }
      throw error;
    }
  }

  async bulk(message: AttendanceBulkMessage): Promise<AttendanceBulkResponse> {
    const workerIds = [...new Set(message.records.map((row) => row.workerId))];
    const known = await this.knownWorkerIds(workerIds);
    if (workerIds.some((id) => !known.has(id))) {
      return { ok: false, reason: 'unknown_worker' };
    }

    try {
      const written = await this.prisma.$transaction(async (tx) =>
        tx.attendanceRecord.createMany({
          data: message.records.map((row) => ({
            workerId: row.workerId,
            workDate: dayValue(message.workDate),
            status: row.status,
            ...(row.overtimeHours === undefined
              ? {}
              : { overtimeHours: row.overtimeHours }),
            ...(row.note === undefined ? {} : { note: row.note }),
            recordedBy: message.actor.userId,
            createdBy: message.actor.userId,
            updatedBy: message.actor.userId,
          })),
        }),
      );
      return { ok: true, recorded: written.count };
    } catch (error) {
      // A day already recorded — or the same worker twice in one sheet.
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_record' };
      }
      throw error;
    }
  }

  async list(message: AttendanceListMessage): Promise<AttendanceListResponse> {
    const where: Prisma.AttendanceRecordWhereInput = {
      ...(message.workerId === undefined ? {} : { workerId: message.workerId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            workDate: {
              ...(message.from === undefined
                ? {}
                : { gte: dayValue(message.from) }),
              ...(message.to === undefined ? {} : { lte: dayValue(message.to) }),
            },
          }),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.attendanceRecord.findMany({
        where,
        orderBy: [{ workDate: 'desc' }, { workerId: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.attendanceRecord.count({ where }),
    ]);

    return {
      ok: true,
      records: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
