import { formatDocNo, nextDocNo } from '@bkdash/common';
import {
  HR_WAGE_PAID_EVENT,
  makeEventEnvelope,
  newEventId,
  type PayrollItemPayMessage,
  type PayrollItemPayResponse,
  type PayrollItemSnapshot,
  type PayrollPeriodApproveMessage,
  type PayrollPeriodApproveResponse,
  type PayrollPeriodCancelMessage,
  type PayrollPeriodCancelResponse,
  type PayrollPeriodCalculateMessage,
  type PayrollPeriodCalculateResponse,
  type PayrollPeriodCreateMessage,
  type PayrollPeriodCreateResponse,
  type PayrollPeriodGetMessage,
  type PayrollPeriodGetResponse,
  type PayrollPeriodSnapshot,
  type PayrollPeriodsListMessage,
  type PayrollPeriodsListResponse,
} from '@bkdash/contracts';
import { Decimal } from 'decimal.js';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { calculatePayroll } from './payroll-calculator.js';

/**
 * Payroll periods and the calculation run (docs/design/09-hr.md, M5.3).
 *
 * A period starts DRAFT and moves to CALCULATED exactly once: the snapshot is
 * written into `payroll_items` (rule 2), and re-running a calculated period is
 * refused (`not_draft`) so an advance is never recovered twice.
 *
 * The calculation is one transaction: it reads the attendance and the ACTIVE
 * adjustments, writes every item, applies each advance and flips the period.
 * If a worker has no rate in force on the period's last day, or a currency has
 * no supplied rate, the whole run is refused — a payroll is not something to
 * half-produce.
 *
 * Advances are recovered greedily in business-date order, capped at the net.
 * `recovered_amount` keeps what a payroll already took, so an advance larger
 * than one net stays ACTIVE with its remainder for the following payroll
 * (ADR-060). The advance's own currency is converted through its `fxRate` and
 * the item's, so a SYP advance can be recovered from a USD salary.
 */

type PeriodRow = Prisma.PayrollPeriodGetPayload<Record<string, never>>;
type ItemRow = Prisma.PayrollItemGetPayload<Record<string, never>>;
type AdjustmentRow = Prisma.WageAdjustmentGetPayload<Record<string, never>>;

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dayValue(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function toPeriodSnapshot(row: PeriodRow): PayrollPeriodSnapshot {
  return {
    periodId: row.id,
    docNo: row.docNo,
    name: row.name,
    startDate: dateOnly(row.startDate),
    endDate: dateOnly(row.endDate),
    status: row.status,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    paidAt: row.paidAt?.toISOString() ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toItemSnapshot(row: ItemRow): PayrollItemSnapshot {
  return {
    itemId: row.id,
    periodId: row.periodId,
    workerId: row.workerId,
    payType: row.payType,
    rate: row.rate.toString(),
    currency: row.currency,
    fxRate: row.fxRate.toString(),
    daysWorked: row.daysWorked.toString(),
    grossAmount: row.grossAmount.toString(),
    overtimeAmount: row.overtimeAmount.toString(),
    bonusAmount: row.bonusAmount.toString(),
    deductionAmount: row.deductionAmount.toString(),
    advanceRecovered: row.advanceRecovered.toString(),
    netAmount: row.netAmount.toString(),
    netBase: row.netBase.toString(),
    status: row.status,
  };
}

interface AttendanceCounts {
  present: number;
  halfDay: number;
  paidLeave: number;
  absent: number;
  unpaidLeave: number;
  overtimeHours: Decimal;
}

interface WorkerAdjustments {
  bonus: Decimal;
  deduction: Decimal;
  overtime: Decimal;
  advances: AdjustmentRow[];
}

function emptyCounts(): AttendanceCounts {
  return {
    present: 0,
    halfDay: 0,
    paidLeave: 0,
    absent: 0,
    unpaidLeave: 0,
    overtimeHours: new Decimal(0),
  };
}

function emptyAdjustments(): WorkerAdjustments {
  return {
    bonus: new Decimal(0),
    deduction: new Decimal(0),
    overtime: new Decimal(0),
    advances: [],
  };
}

export interface PayrollServiceOptions {
  /** `BASE_CURRENCY`; a worker paid in it needs no supplied rate. */
  baseCurrency: string;
  /** `PAYROLL_OVERTIME_COEFFICIENT` (09-hr.md rule 3). */
  overtimeCoefficient: number;
  /** Writes `hr.wage.paid.v1` in the payment's transaction (M5.4). */
  outbox?: OutboxService;
  /** Injectable clock so a test can pin the payment date. */
  now?: () => Date;
}

export class PayrollService {
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    private readonly options: PayrollServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async create(
    message: PayrollPeriodCreateMessage,
  ): Promise<PayrollPeriodCreateResponse> {
    if (message.endDate < message.startDate) {
      return { ok: false, reason: 'invalid_range' };
    }
    const startDate = dayValue(message.startDate);
    const endDate = dayValue(message.endDate);
    const year = startDate.getUTCFullYear();

    try {
      const period = await this.prisma.$transaction(async (tx) => {
        const sequence = await nextDocNo(tx, 'PRL', year);
        return tx.payrollPeriod.create({
          data: {
            docNo: formatDocNo('PRL', year, sequence),
            name: message.name,
            startDate,
            endDate,
            createdBy: message.actor.userId,
            updatedBy: message.actor.userId,
          },
        });
      });
      return { ok: true, period: toPeriodSnapshot(period) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_period' };
      }
      throw error;
    }
  }

  async calculate(
    message: PayrollPeriodCalculateMessage,
  ): Promise<PayrollPeriodCalculateResponse> {
    const baseCurrency = this.options.baseCurrency;
    const coefficient = String(this.options.overtimeCoefficient);

    return this.prisma.$transaction(async (tx) => {
      const period = await tx.payrollPeriod.findUnique({
        where: { id: message.periodId },
      });
      if (period === null) {
        return { ok: false, reason: 'not_found' } as const;
      }
      if (period.status !== 'DRAFT') {
        return { ok: false, reason: 'not_draft' } as const;
      }

      const daysInPeriod =
        Math.round(
          (period.endDate.getTime() - period.startDate.getTime()) / 86_400_000,
        ) + 1;

      const workers = await tx.worker.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { code: 'asc' },
      });
      const workerIds = workers.map((worker) => worker.id);

      // Lock the advances this run may recover BEFORE reading them. A void that
      // arrives during the calculation waits on these rows and then fails its
      // own conditional claim (`recovered_amount > 0`), and a void that already
      // committed is no longer ACTIVE, so it is not selected here. Without the
      // lock the recovery write could land on a row voided in between and
      // resurrect it as ACTIVE (M5.4b).
      await tx.$queryRawUnsafe(
        `SELECT id
           FROM wage_adjustments
          WHERE status = 'ACTIVE'
            AND business_date <= $1::date
            AND worker_id IN (SELECT id FROM workers WHERE status = 'ACTIVE')
          ORDER BY id
          FOR UPDATE`,
        dateOnly(period.endDate),
      );

      const [attendanceRows, rateRows, adjustments] = await Promise.all([
        tx.attendanceRecord.findMany({
          where: {
            workerId: { in: workerIds },
            workDate: { gte: period.startDate, lte: period.endDate },
          },
        }),
        tx.workerRate.findMany({
          where: {
            workerId: { in: workerIds },
            effectiveFrom: { lte: period.endDate },
            OR: [
              { effectiveTo: null },
              { effectiveTo: { gte: period.endDate } },
            ],
          },
          orderBy: { effectiveFrom: 'desc' },
        }),
        tx.wageAdjustment.findMany({
          where: {
            workerId: { in: workerIds },
            status: 'ACTIVE',
            businessDate: { lte: period.endDate },
          },
          orderBy: [{ businessDate: 'asc' }, { createdAt: 'asc' }],
        }),
      ]);

      const rateByWorker = new Map<string, (typeof rateRows)[number]>();
      for (const row of rateRows) {
        // Ordered newest first: the first row seen is the one in force.
        if (!rateByWorker.has(row.workerId)) {
          rateByWorker.set(row.workerId, row);
        }
      }

      const counts = new Map<string, AttendanceCounts>();
      for (const row of attendanceRows) {
        const entry = counts.get(row.workerId) ?? emptyCounts();
        switch (row.status) {
          case 'PRESENT':
            entry.present += 1;
            break;
          case 'HALF_DAY':
            entry.halfDay += 1;
            break;
          case 'PAID_LEAVE':
            entry.paidLeave += 1;
            break;
          case 'ABSENT':
            entry.absent += 1;
            break;
          case 'UNPAID_LEAVE':
            entry.unpaidLeave += 1;
            break;
          case 'HOLIDAY':
            // Neither paid nor deducted: the day is simply not worked.
            break;
        }
        entry.overtimeHours = entry.overtimeHours.plus(row.overtimeHours.toString());
        counts.set(row.workerId, entry);
      }

      const byWorker = new Map<string, WorkerAdjustments>();
      for (const row of adjustments) {
        const entry = byWorker.get(row.workerId) ?? emptyAdjustments();
        if (row.kind === 'ADVANCE') {
          entry.advances.push(row);
        } else if (row.businessDate.getTime() >= period.startDate.getTime()) {
          // A bonus or a deduction belongs to the period its business date
          // falls in; an advance is recovered whenever it is still owed.
          const amount = new Decimal(row.amount.toString());
          if (row.kind === 'BONUS') {
            entry.bonus = entry.bonus.plus(amount);
          } else if (row.kind === 'DEDUCTION') {
            entry.deduction = entry.deduction.plus(amount);
          } else {
            entry.overtime = entry.overtime.plus(amount);
          }
        }
        byWorker.set(row.workerId, entry);
      }

      // Phase one: compute every item WITHOUT writing. Returning a refusal
      // from inside a `$transaction` callback commits the callback's work, so
      // a missing rate or currency would otherwise leave a half-written
      // payroll behind unless the refusal comes before the first insert.
      interface Plan {
        workerId: string;
        payType: 'DAILY' | 'MONTHLY';
        currency: string;
        rateRow: (typeof rateRows)[number];
        fxRateText: string;
        fxRate: Decimal;
        adjustment: WorkerAdjustments;
        calculation: ReturnType<typeof calculatePayroll>;
      }
      const plans: Plan[] = [];

      for (const worker of workers) {
        const rateRow = rateByWorker.get(worker.id);
        if (rateRow === undefined) {
          // A worker with no pay rate cannot be paid: refuse the whole run
          // rather than quietly leaving them out of the payroll.
          return { ok: false, reason: 'missing_rate' } as const;
        }

        const currency = worker.payCurrency;
        const fxRateText =
          currency === baseCurrency ? '1' : message.fxRates[currency];
        if (fxRateText === undefined) {
          return { ok: false, reason: 'missing_fx_rate' } as const;
        }
        const fxRate = new Decimal(fxRateText);

        const attendance = counts.get(worker.id) ?? emptyCounts();
        const adjustment = byWorker.get(worker.id) ?? emptyAdjustments();

        // Advances are converted into the worker's currency here, where the
        // two rates live; the calculator stays currency-blind.
        const advances = adjustment.advances
          .map((row) => {
            const remainingOwn = new Decimal(row.amount.toString()).minus(
              row.recoveredAmount.toString(),
            );
            const remaining = remainingOwn
              .times(row.fxRate.toString())
              .dividedBy(fxRate);
            return {
              adjustmentId: row.id,
              remaining: Decimal.max(remaining, 0).toFixed(2),
            };
          })
          .filter((row) => new Decimal(row.remaining).gt(0));

        const calculation = calculatePayroll({
          payType: worker.payType,
          rate: rateRow.rate.toString(),
          fxRate: fxRateText,
          daysInPeriod,
          attendance: {
            present: attendance.present,
            halfDay: attendance.halfDay,
            paidLeave: attendance.paidLeave,
            absent: attendance.absent,
            unpaidLeave: attendance.unpaidLeave,
            overtimeHours: attendance.overtimeHours.toString(),
          },
          bonus: adjustment.bonus.toString(),
          deduction: adjustment.deduction.toString(),
          overtimeAdjustment: adjustment.overtime.toString(),
          advances,
          overtimeCoefficient: coefficient,
        });

        plans.push({
          workerId: worker.id,
          payType: worker.payType,
          currency,
          rateRow,
          fxRateText,
          fxRate,
          adjustment,
          calculation,
        });
      }

      // Phase two: every refusal is behind us, so the writes are safe.
      let items = 0;
      let totalNetBase = new Decimal(0);

      for (const plan of plans) {
        const item = await tx.payrollItem.create({
          data: {
            periodId: period.id,
            workerId: plan.workerId,
            payType: plan.payType,
            rate: plan.rateRow.rate.toString(),
            currency: plan.currency,
            fxRate: plan.fxRateText,
            daysWorked: plan.calculation.daysWorked,
            grossAmount: plan.calculation.grossAmount,
            overtimeAmount: plan.calculation.overtimeAmount,
            bonusAmount: plan.calculation.bonusAmount,
            deductionAmount: plan.calculation.deductionAmount,
            advanceRecovered: plan.calculation.advanceRecovered,
            netAmount: plan.calculation.netAmount,
            netBase: plan.calculation.netBase,
          },
        });
        items += 1;
        totalNetBase = totalNetBase.plus(plan.calculation.netBase);

        for (const applied of plan.calculation.appliedAdvances) {
          const row = plan.adjustment.advances.find(
            (advance) => advance.id === applied.adjustmentId,
          );
          if (row === undefined) {
            continue;
          }
          const consumedOwn = new Decimal(applied.taken)
            .times(plan.fxRate)
            .dividedBy(row.fxRate.toString())
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          const recovered = Decimal.min(
            new Decimal(row.recoveredAmount.toString()).plus(consumedOwn),
            new Decimal(row.amount.toString()),
          );
          const fullyRecovered = recovered.gte(row.amount.toString());
          await tx.wageAdjustment.update({
            where: { id: row.id },
            data: {
              recoveredAmount: recovered.toFixed(2),
              payrollItemId: item.id,
              status: fullyRecovered ? 'APPLIED' : 'ACTIVE',
              updatedBy: message.actor.userId,
            },
          });
        }
      }

      const updated = await tx.payrollPeriod.update({
        where: { id: period.id },
        data: {
          status: 'CALCULATED',
          updatedBy: message.actor.userId,
        },
      });

      return {
        ok: true,
        period: toPeriodSnapshot(updated),
        items,
        totalNetBase: totalNetBase.toDecimalPlaces(2).toFixed(2),
      } as const;
    });
  }

  /**
   * CALCULATED → APPROVED (M5.4). From here the snapshot is final: the period
   * can no longer be recalculated, and every item is paid from these amounts.
   */
  async approve(
    message: PayrollPeriodApproveMessage,
  ): Promise<PayrollPeriodApproveResponse> {
    const period = await this.prisma.payrollPeriod.findUnique({
      where: { id: message.periodId },
    });
    if (period === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (period.status !== 'CALCULATED') {
      return { ok: false, reason: 'not_calculated' };
    }

    const updated = await this.prisma.payrollPeriod.update({
      where: { id: period.id },
      data: {
        status: 'APPROVED',
        // `<doc>`: confirmedAt/By IS the approval (09-hr.md).
        confirmedAt: this.now(),
        confirmedBy: message.actor.userId,
        version: { increment: 1 },
        updatedBy: message.actor.userId,
      },
    });
    return { ok: true, period: toPeriodSnapshot(updated) };
  }

  /**
   * An unpaid period is cancelled with who/when/why. A period with any paid
   * item is refused: the wages already left, and reversing a payment is a
   * finance decision, not a payroll edit.
   */
  async cancel(
    message: PayrollPeriodCancelMessage,
  ): Promise<PayrollPeriodCancelResponse> {
    const period = await this.prisma.payrollPeriod.findUnique({
      where: { id: message.periodId },
      include: {
        items: { where: { status: 'PAID' }, select: { id: true } },
      },
    });
    if (period === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (period.status === 'CANCELLED') {
      return { ok: false, reason: 'already_cancelled' };
    }
    if (period.status === 'PAID' || period.items.length > 0) {
      return { ok: false, reason: 'already_paid' };
    }

    const updated = await this.prisma.payrollPeriod.update({
      where: { id: period.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: this.now(),
        cancelledBy: message.actor.userId,
        cancelReason: message.reason,
        version: { increment: 1 },
        updatedBy: message.actor.userId,
      },
    });
    return { ok: true, period: toPeriodSnapshot(updated) };
  }

  /**
   * One item, one payment (09-hr.md rule 4). The conditional update is the
   * guard: only the transaction that moves the row out of PENDING publishes
   * `hr.wage.paid.v1`, so paying an item twice answers `already_paid` and
   * leaves one event. When the last item is paid the period closes as PAID.
   */
  async payItem(message: PayrollItemPayMessage): Promise<PayrollItemPayResponse> {
    return this.prisma.$transaction(async (tx) => {
      const item = await tx.payrollItem.findUnique({
        where: { id: message.itemId },
        include: {
          period: true,
          worker: { select: { fullName: true } },
        },
      });
      if (item === null) {
        return { ok: false, reason: 'not_found' } as const;
      }
      // The item's own state first: a second payment of a paid item is that,
      // not a complaint about the period (which may have closed as PAID).
      if (item.status === 'PAID') {
        return { ok: false, reason: 'already_paid' } as const;
      }
      if (item.period.status !== 'APPROVED') {
        return { ok: false, reason: 'not_approved' } as const;
      }

      const paidAt = this.now();
      const businessDate =
        message.businessDate ?? paidAt.toISOString().slice(0, 10);

      const claimed = await tx.payrollItem.updateMany({
        where: { id: item.id, status: 'PENDING' },
        data: {
          status: 'PAID',
          paidAt,
          paidBy: message.actor.userId,
          method: message.method,
          ...(message.accountId === undefined
            ? {}
            : { accountId: message.accountId }),
          ...(message.reference === undefined
            ? {}
            : { reference: message.reference }),
          ...(message.note === undefined ? {} : { note: message.note }),
        },
      });
      if (claimed.count === 0) {
        return { ok: false, reason: 'already_paid' } as const;
      }

      const updated = await tx.payrollItem.findUniqueOrThrow({
        where: { id: item.id },
      });

      if (this.options.outbox !== undefined) {
        await this.options.outbox.add(
          tx,
          makeEventEnvelope({
            type: HR_WAGE_PAID_EVENT,
            version: 1,
            producer: 'hr',
            occurredAt: paidAt.toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              payrollItemId: updated.id,
              workerId: updated.workerId,
              workerName: item.worker.fullName,
              netAmount: updated.netAmount.toString(),
              currency: updated.currency,
              fxRate: updated.fxRate.toString(),
              accountId: updated.accountId,
              periodName: item.period.name,
              businessDate,
            },
          }),
          { aggregateType: 'PayrollItem', aggregateId: updated.id },
        );
      }

      const stillPending = await tx.payrollItem.count({
        where: { periodId: item.periodId, status: 'PENDING' },
      });
      const period =
        stillPending === 0
          ? await tx.payrollPeriod.update({
              where: { id: item.periodId },
              data: {
                status: 'PAID',
                paidAt,
                paidBy: message.actor.userId,
                version: { increment: 1 },
                updatedBy: message.actor.userId,
              },
            })
          : await tx.payrollPeriod.findUniqueOrThrow({
              where: { id: item.periodId },
            });

      return {
        ok: true,
        item: toItemSnapshot(updated),
        period: toPeriodSnapshot(period),
      } as const;
    });
  }

  async get(
    message: PayrollPeriodGetMessage,
  ): Promise<PayrollPeriodGetResponse> {
    const period = await this.prisma.payrollPeriod.findUnique({
      where: { id: message.periodId },
      include: { items: { orderBy: { workerId: 'asc' } } },
    });
    if (period === null) {
      return { ok: false, reason: 'not_found' };
    }
    return {
      ok: true,
      period: toPeriodSnapshot(period),
      items: period.items.map(toItemSnapshot),
    };
  }

  async list(
    message: PayrollPeriodsListMessage,
  ): Promise<PayrollPeriodsListResponse> {
    const where: Prisma.PayrollPeriodWhereInput =
      message.status === undefined ? {} : { status: message.status };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.payrollPeriod.findMany({
        where,
        orderBy: [{ startDate: 'desc' }, { docNo: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.payrollPeriod.count({ where }),
    ]);
    return {
      ok: true,
      periods: rows.map(toPeriodSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
