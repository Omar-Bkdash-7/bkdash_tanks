import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
  makeEventEnvelope,
  newEventId,
  type WageAdjustmentCreateMessage,
  type WageAdjustmentCreateResponse,
  type WageAdjustmentsListMessage,
  type WageAdjustmentsListResponse,
  type WageAdjustmentVoidMessage,
  type WageAdjustmentVoidResponse,
  type WageAdjustmentSnapshot,
} from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit } from '../audit/audit-trail.js';

/**
 * Advances, deductions, bonuses and overtime pay (docs/design/09-hr.md
 * `wage_adjustments`, M5.2).
 *
 * An ADVANCE is money that leaves the cashbox when it is recorded, so the row
 * and the `hr.advance.paid.v1` event commit in the SAME transaction (the
 * transactional outbox, 13-flows.md): finance either learns about the money or
 * the advance does not exist. A deduction, a bonus and an overtime payment are
 * amounts a payroll applies later (M5.3) and publish nothing here.
 *
 * The event is written once per advance, because an advance is created once:
 * the row's id is the aggregate id, so a retried publish dedupes at the
 * consumer by message id.
 *
 * Voiding follows 09-hr.md: an ACTIVE row is reversed with who/when/why; a row
 * a payroll already APPLIED may not be voided — the payroll snapshot is the
 * record of what was paid, and correcting it is a payroll decision, not an
 * adjustment edit.
 *
 * An advance is "already money out" at record time, so voiding it also settles
 * its event: while `hr.advance.paid.v1` is still sitting unpublished in the
 * outbox it is deleted (finance never heard of the money), and once it HAS been
 * published the reversal travels as `hr.advance.voided.v1` in the same
 * transaction. Either way finance's ledger and hr's rows cannot disagree about
 * whether the advance happened.
 *
 * Every adjustment is a pay decision, so it is written to `audit_trail` in the
 * same transaction (ADR-058).
 */

type AdjustmentRow = Prisma.WageAdjustmentGetPayload<Record<string, never>>;

function dateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dayValue(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function toSnapshot(row: AdjustmentRow): WageAdjustmentSnapshot {
  return {
    adjustmentId: row.id,
    workerId: row.workerId,
    kind: row.kind,
    amount: row.amount.toString(),
    currency: row.currency,
    fxRate: row.fxRate.toString(),
    businessDate: dateOnly(row.businessDate),
    status: row.status,
    payrollItemId: row.payrollItemId,
    method: row.method,
    accountId: row.accountId,
    reason: row.reason,
    voidedAt: row.voidedAt?.toISOString() ?? null,
    voidedBy: row.voidedBy,
    voidReason: row.voidReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class AdjustmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(
    message: WageAdjustmentCreateMessage,
  ): Promise<WageAdjustmentCreateResponse> {
    const worker = await this.prisma.worker.findUnique({
      where: { id: message.workerId },
      select: { id: true, fullName: true },
    });
    if (worker === null) {
      return { ok: false, reason: 'unknown_worker' };
    }

    const row = await this.prisma.$transaction(async (tx) => {
      const created = await tx.wageAdjustment.create({
        data: {
          workerId: message.workerId,
          kind: message.kind,
          amount: message.amount,
          currency: message.currency,
          fxRate: message.fxRate,
          businessDate: dayValue(message.businessDate),
          ...(message.method === undefined ? {} : { method: message.method }),
          ...(message.accountId === undefined
            ? {}
            : { accountId: message.accountId }),
          ...(message.reason === undefined ? {} : { reason: message.reason }),
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
        },
      });

      await recordAudit(tx, {
        entityType: 'WageAdjustment',
        entityId: created.id,
        action: 'CREATE',
        changes: {
          kind: [null, created.kind],
          amount: [null, created.amount.toString()],
          currency: [null, created.currency],
        },
        actorId: message.actor.userId,
      });

      // An advance is paid now: the event leaves with the row, never after it.
      if (created.kind === 'ADVANCE') {
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: HR_ADVANCE_PAID_EVENT,
            version: 1,
            producer: 'hr',
            occurredAt: this.now().toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              adjustmentId: created.id,
              workerId: worker.id,
              workerName: worker.fullName,
              amount: created.amount.toString(),
              currency: created.currency,
              fxRate: created.fxRate.toString(),
              accountId: created.accountId,
              businessDate: dateOnly(created.businessDate),
            },
          }),
          { aggregateType: 'WageAdjustment', aggregateId: created.id },
        );
      }

      return created;
    });

    return { ok: true, adjustment: toSnapshot(row) };
  }

  /**
   * The void is ONE conditional claim, never a read followed by a write:
   * `status = 'ACTIVE'` and `recovered_amount = 0` are re-checked under the row
   * lock, so a payroll that recovers the advance at the same moment wins and
   * this answers `partially_recovered`. That is the point — a partly recovered
   * advance is still ACTIVE, and voiding it would hide money that already left
   * a payslip (M5.3 wrote `recovered_amount`) while that payslip keeps claiming
   * the deduction.
   *
   * The transaction also re-reads the row after a lost claim to name the reason
   * (`already_voided`, `already_applied`, `partially_recovered`).
   */
  async void(message: WageAdjustmentVoidMessage): Promise<WageAdjustmentVoidResponse> {
    const voidedAt = this.now();
    const outcome = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.wageAdjustment.findUnique({
        where: { id: message.adjustmentId },
      });
      if (existing === null) {
        return { ok: false, reason: 'not_found' } as const;
      }

      const claimed = await tx.wageAdjustment.updateMany({
        where: {
          id: message.adjustmentId,
          status: 'ACTIVE',
          recoveredAmount: { lte: 0 },
        },
        data: {
          status: 'VOIDED',
          voidedAt,
          voidedBy: message.actor.userId,
          voidReason: message.reason,
          updatedBy: message.actor.userId,
        },
      });

      if (claimed.count === 0) {
        const current = await tx.wageAdjustment.findUniqueOrThrow({
          where: { id: message.adjustmentId },
        });
        if (current.status === 'VOIDED') {
          return { ok: false, reason: 'already_voided' } as const;
        }
        if (current.status === 'APPLIED') {
          return { ok: false, reason: 'already_applied' } as const;
        }
        return { ok: false, reason: 'partially_recovered' } as const;
      }

      const updated = await tx.wageAdjustment.findUniqueOrThrow({
        where: { id: message.adjustmentId },
      });

      // The pending paid event, if any, is cancelled here: finance must not
      // learn about an advance that was voided before the broker took it. The
      // delete is conditional on `published_at IS NULL`, and the publisher
      // holds the same row lock while it publishes, so either we drop the row
      // before it goes out, or it has already gone out — never both.
      if (existing.kind === 'ADVANCE') {
        const cancelled = await tx.outboxEvent.deleteMany({
          where: {
            type: HR_ADVANCE_PAID_EVENT,
            aggregateId: updated.id,
            publishedAt: null,
          },
        });

        // Already published: finance has booked the money, so the reversal has
        // to travel the same way.
        if (cancelled.count === 0) {
          await this.outbox.add(
            tx,
            makeEventEnvelope({
              type: HR_ADVANCE_VOIDED_EVENT,
              version: 1,
              producer: 'hr',
              occurredAt: this.now().toISOString(),
              correlationId: newEventId(),
              actor: { userId: message.actor.userId },
              data: { adjustmentId: updated.id },
            }),
            { aggregateType: 'WageAdjustment', aggregateId: updated.id },
          );
        }
      }

      await recordAudit(tx, {
        entityType: 'WageAdjustment',
        entityId: updated.id,
        action: 'UPDATE',
        changes: { status: [existing.status, updated.status] },
        actorId: message.actor.userId,
      });

      return { ok: true, row: updated } as const;
    });

    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    return { ok: true, adjustment: toSnapshot(outcome.row) };
  }

  async list(message: WageAdjustmentsListMessage): Promise<WageAdjustmentsListResponse> {
    const where: Prisma.WageAdjustmentWhereInput = {
      ...(message.workerId === undefined ? {} : { workerId: message.workerId }),
      ...(message.kind === undefined ? {} : { kind: message.kind }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            businessDate: {
              ...(message.from === undefined
                ? {}
                : { gte: dayValue(message.from) }),
              ...(message.to === undefined ? {} : { lte: dayValue(message.to) }),
            },
          }),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.wageAdjustment.findMany({
        where,
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.wageAdjustment.count({ where }),
    ]);

    return {
      ok: true,
      adjustments: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
