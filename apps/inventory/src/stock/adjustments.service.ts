import {
  adjustmentLineIssues,
  type AdjustmentCancelMessage,
  type AdjustmentCancelResponse,
  type AdjustmentConfirmMessage,
  type AdjustmentConfirmResponse,
  type AdjustmentCreateMessage,
  type AdjustmentCreateResponse,
  type AdjustmentGetMessage,
  type AdjustmentGetResponse,
  type AdjustmentLineInput,
  type AdjustmentListMessage,
  type AdjustmentListResponse,
  type AdjustmentSnapshot,
  type AdjustmentUpdateMessage,
  type AdjustmentUpdateResponse,
} from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
import { decimalOf } from '@bkdash/money';
import type { Prisma } from '../generated/prisma/client.js';
import { InsufficientStockError, InvalidMovementError } from './stock-errors.js';
import { StockEngine, type StockMovementRequest } from './stock-engine.js';

/** Structural surface the adjustment document needs. */
type DbClient = Pick<
  Prisma.TransactionClient,
  | 'stockAdjustment'
  | 'stockAdjustmentLine'
  | 'stockBalance'
  | 'stockMovement'
  | 'item'
  | 'statusHistory'
  | '$queryRawUnsafe'
> & {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

export type AdjustmentDocWithLines = Prisma.StockAdjustmentGetPayload<{
  include: { lines: true };
}>;

/** The locked row of `stock_balances` (decimals read as text, never float). */
interface BalanceRow {
  item_id: string;
  on_hand: string;
  avg_cost_base: string;
}

const LOCK_DOC_SQL = `SELECT id FROM stock_adjustments
 WHERE id = $1::uuid
   FOR UPDATE`.trim();

const LOCK_BALANCES_SQL = `SELECT item_id,
       on_hand::text       AS on_hand,
       avg_cost_base::text AS avg_cost_base
  FROM stock_balances
 WHERE item_id = ANY($1::uuid[])
 ORDER BY item_id
   FOR UPDATE`.trim();

const DOC_INCLUDE = { lines: true } satisfies Prisma.StockAdjustmentInclude;

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function dateOnly(value: Date): string {
  // businessDate is a DATE column; Prisma hands back UTC midnight.
  return value.toISOString().slice(0, 10);
}

function byLineNo(
  doc: AdjustmentDocWithLines,
): AdjustmentDocWithLines['lines'] {
  return [...doc.lines].sort((a, b) => a.lineNo - b.lineNo);
}

/** The catalogue snapshot of one adjustment document and its lines. */
export function toAdjustmentSnapshot(
  doc: AdjustmentDocWithLines,
): AdjustmentSnapshot {
  return {
    adjustmentId: doc.id,
    docNo: doc.docNo,
    type: doc.type,
    status: doc.status,
    reason: doc.reason,
    businessDate: dateOnly(doc.businessDate),
    version: doc.version,
    confirmedAt: isoOrNull(doc.confirmedAt),
    confirmedBy: doc.confirmedBy,
    cancelledAt: isoOrNull(doc.cancelledAt),
    cancelledBy: doc.cancelledBy,
    cancelReason: doc.cancelReason,
    lines: byLineNo(doc).map((line) => ({
      lineId: line.id,
      itemId: line.itemId,
      lineNo: line.lineNo,
      systemQty: line.systemQty.toString(),
      countedQty: line.countedQty === null ? null : line.countedQty.toString(),
      deltaQty: line.deltaQty.toString(),
      unitCostBase:
        line.unitCostBase === null ? null : line.unitCostBase.toString(),
      note: line.note,
    })),
  };
}

/** An explicit `lineNo` used by two lines of the same document. */
function duplicateLineNo(lines: ReadonlyArray<AdjustmentLineInput>): boolean {
  const seen = new Set<number>();
  for (const line of lines) {
    if (line.lineNo === undefined) continue;
    if (seen.has(line.lineNo)) return true;
    seen.add(line.lineNo);
  }
  return false;
}

function lineData(line: AdjustmentLineInput, index: number): {
  itemId: string;
  lineNo: number;
  systemQty: string;
  countedQty: string | null;
  deltaQty: string;
  unitCostBase: string | null;
  note: string | null;
} {
  return {
    itemId: line.itemId,
    lineNo: line.lineNo ?? index + 1,
    // systemQty and deltaQty are confirm-time values; a draft stores the
    // placeholders (the columns are not nullable — the design), except the
    // delta a MANUAL line enters directly.
    systemQty: '0',
    countedQty: line.countedQty ?? null,
    deltaQty: line.deltaQty ?? '0',
    unitCostBase: line.unitCostBase ?? null,
    note: line.note ?? null,
  };
}

type UpdateDecision =
  | { ok: true; doc: AdjustmentDocWithLines }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'not_draft'
        | 'version_conflict'
        | 'invalid_line'
        | 'unknown_item'
        | 'duplicate_item';
    };

type ConfirmDecision =
  | { ok: true; doc: AdjustmentDocWithLines }
  | { ok: false; reason: 'not_found' | 'not_draft' | 'version_conflict' };

type CancelDecision =
  | { ok: true; doc: AdjustmentDocWithLines }
  | { ok: false; reason: 'not_found' };

/**
 * The stock adjustment document of docs/tasks/m2.md M2.4
 * (docs/design/05-inventory.md "stock_adjustments", 13-flows.md flow 5):
 * OPENING (go-live), STOCKTAKE (physical count) and MANUAL (direct
 * difference) corrections that stay DRAFT until they are confirmed.
 *
 * Confirming is one transaction:
 *
 * - the document row is locked (`SELECT ... FOR UPDATE`), so a redelivered
 *   confirm re-answers the confirmed state instead of working twice, and two
 *   concurrent confirms serialise;
 * - every touched balance row is locked in ascending `itemId` order (rule 4,
 *   the engine's own order) and its `on_hand` becomes the line's
 *   `systemQty` — the difference is therefore computed against the very
 *   balance the engine will start from, not against a stale read;
 * - the movements are generated through `StockEngine.apply` (OPENING type for
 *   an OPENING document, ADJUSTMENT otherwise; a zero delta generates no
 *   movement), so idempotency keys, the weighted average, the negative policy
 *   and `balanceAfter`/`avgCostAfter` are the engine's, not reimplemented;
 * - the status flip, the `status_history` row (03-common-tables.md) and the
 *   movements commit or roll back together.
 *
 * Cancelling a DRAFT frees the document untouched. Cancelling a CONFIRMED
 * document reverses its movements through the engine (a reversal per applied
 * movement, `:REV` keys, original type and cost), so the ledger keeps its
 * append-only correction trail (02-conventions.md "Deletion").
 *
 * No event is published: 12-events.md reserves `inventory.stock-low.v1` and
 * `inventory.item.changed.v1` for inventory, and the adjustment's observable
 * output IS its movement rows. Permission `inventory:adjust` is a JWT claim
 * the gateway checks (M2.11); the actor lands in the audit columns.
 */
export class AdjustmentsService {
  private readonly prisma: DbClient;
  private readonly engine: StockEngine;

  constructor(options: {
    prisma: DbClient;
    engine?: StockEngine;
  }) {
    this.prisma = options.prisma;
    this.engine = options.engine ?? new StockEngine();
  }

  async create(
    message: AdjustmentCreateMessage,
  ): Promise<AdjustmentCreateResponse> {
    if (new Set(message.lines.map((line) => line.itemId)).size !== message.lines.length) {
      return { ok: false, reason: 'duplicate_item' };
    }
    const itemIds = [...new Set(message.lines.map((line) => line.itemId))];
    const items = await this.prisma.item.findMany({
      where: { id: { in: itemIds } },
      select: { id: true },
    });
    if (items.length !== itemIds.length) {
      return { ok: false, reason: 'unknown_item' };
    }

    // The number is allocated in the same transaction that inserts the
    // document (a rollback leaves no gap — 03-common-tables.md). The period
    // is the business date's year, so ADJ-2027 starts from 1 again.
    const year = Number(message.businessDate.slice(0, 4));
    const doc = await this.prisma.$transaction(async (tx) => {
      const docNo = formatDocNo('ADJ', year, await nextDocNo(tx, 'ADJ', year));
      const created = await tx.stockAdjustment.create({
        data: {
          docNo,
          type: message.type,
          ...(message.reason === undefined ? {} : { reason: message.reason }),
          businessDate: new Date(`${message.businessDate}T00:00:00Z`),
          createdBy: message.actor.userId,
          lines: {
            create: message.lines.map((line, index) => lineData(line, index)),
          },
        },
        include: DOC_INCLUDE,
      });
      await tx.statusHistory.create({
        data: {
          entityType: 'StockAdjustment',
          entityId: created.id,
          fromStatus: null,
          toStatus: 'DRAFT',
          actorId: message.actor.userId,
        },
      });
      return created;
    });

    return { ok: true, adjustment: toAdjustmentSnapshot(doc) };
  }

  async update(
    message: AdjustmentUpdateMessage,
  ): Promise<AdjustmentUpdateResponse> {
    const decision: UpdateDecision = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(LOCK_DOC_SQL, message.adjustmentId);
        const doc = await tx.stockAdjustment.findUnique({
          where: { id: message.adjustmentId },
          include: DOC_INCLUDE,
        });
        if (doc === null) return { ok: false, reason: 'not_found' };
        // A document is editable while it is a draft only: confirmed numbers
        // already fed the ledger (02-conventions.md "Deletion").
        if (doc.status !== 'DRAFT') return { ok: false, reason: 'not_draft' };
        if (
          message.expectedVersion !== undefined &&
          message.expectedVersion !== doc.version
        ) {
          return { ok: false, reason: 'version_conflict' };
        }

        if (message.lines !== undefined) {
          // The document's type is immutable, so the per-type line rules can
          // be checked here even though the message carries no type.
          if (
            adjustmentLineIssues(doc.type, message.lines).length > 0 ||
            duplicateLineNo(message.lines)
          ) {
            return { ok: false, reason: 'invalid_line' };
          }
          const itemIds = [...new Set(message.lines.map((line) => line.itemId))];
          const items = await tx.item.findMany({
            where: { id: { in: itemIds } },
            select: { id: true },
          });
          if (items.length !== itemIds.length) {
            return { ok: false, reason: 'unknown_item' };
          }
          if (
            new Set(message.lines.map((line) => line.itemId)).size !==
            message.lines.length
          ) {
            return { ok: false, reason: 'duplicate_item' };
          }
          await tx.stockAdjustmentLine.deleteMany({
            where: { adjustmentId: doc.id },
          });
          await tx.stockAdjustmentLine.createMany({
            data: message.lines.map((line, index) => ({
              adjustmentId: doc.id,
              ...lineData(line, index),
            })),
          });
        }

        return {
          ok: true,
          doc: await tx.stockAdjustment.update({
            where: { id: doc.id },
            data: {
              updatedBy: message.actor.userId,
              version: { increment: 1 },
              ...(message.reason === undefined ? {} : { reason: message.reason }),
              ...(message.businessDate === undefined
                ? {}
                : {
                    businessDate: new Date(
                      `${message.businessDate}T00:00:00Z`,
                    ),
                  }),
            },
            include: DOC_INCLUDE,
          }),
        };
      },
    );

    if (!decision.ok) return decision;
    return { ok: true, adjustment: toAdjustmentSnapshot(decision.doc) };
  }

  async confirm(
    message: AdjustmentConfirmMessage,
  ): Promise<AdjustmentConfirmResponse> {
    try {
      const decision: ConfirmDecision = await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(LOCK_DOC_SQL, message.adjustmentId);
          const doc = await tx.stockAdjustment.findUnique({
            where: { id: message.adjustmentId },
            include: DOC_INCLUDE,
          });
          if (doc === null) return { ok: false, reason: 'not_found' };
          if (doc.status === 'CONFIRMED') {
            // Idempotent: the redelivered confirm re-answers the end state.
            // The movements' unique keys would refuse a repeat anyway; this
            // answers without touching anything.
            return { ok: true, doc };
          }
          if (doc.status !== 'DRAFT') {
            return { ok: false, reason: 'not_draft' };
          }
          if (
            message.expectedVersion !== undefined &&
            message.expectedVersion !== doc.version
          ) {
            return { ok: false, reason: 'version_conflict' };
          }

          const lines = byLineNo(doc);
          const itemIds = [...new Set(lines.map((line) => line.itemId))].sort();

          // Rule 4: the balances are locked in ascending itemId order BEFORE
          // anything is computed, so the captured `systemQty` is exactly the
          // state the engine will start from. A first-touch item (no row yet)
          // reads as 0 and the engine creates its zero row.
          const balances = await tx.$queryRawUnsafe<BalanceRow[]>(
            LOCK_BALANCES_SQL,
            itemIds,
          );
          const onHand = new Map(balances.map((row) => [row.item_id, row]));

          const requests: StockMovementRequest[] = [];
          for (const line of lines) {
            const systemQty = decimalOf(
              onHand.get(line.itemId)?.on_hand ?? '0',
            );
            const delta =
              line.countedQty !== null
                ? decimalOf(line.countedQty.toString()).minus(systemQty)
                : decimalOf(line.deltaQty.toString());
            await tx.stockAdjustmentLine.update({
              where: { id: line.id },
              data: {
                systemQty: systemQty.toString(),
                deltaQty: delta.toString(),
              },
            });
            if (delta.isZero()) continue; // the count matched the system

            const avgCost =
              onHand.get(line.itemId)?.avg_cost_base ?? '0';
            requests.push({
              itemId: line.itemId,
              type: doc.type === 'OPENING' ? 'OPENING' : 'ADJUSTMENT',
              quantity: delta.toString(),
              // A positive delta carries its line cost; a STOCKTAKE gain
              // without one is stock found at the current average. A negative
              // delta is priced at the average by the engine (rule 2).
              ...(delta.isPositive()
                ? {
                    unitCostBase:
                      line.unitCostBase?.toString() ?? avgCost,
                  }
                : {}),
              sourceType: 'STOCK_ADJUSTMENT',
              sourceId: doc.id,
              sourceLineId: line.id,
              seq: 1,
              businessDate: doc.businessDate,
              note: line.note,
              createdBy: message.actor.userId,
            });
          }

          await this.engine.apply(tx, requests);

          const confirmed = await tx.stockAdjustment.update({
            where: { id: doc.id },
            data: {
              status: 'CONFIRMED',
              confirmedAt: new Date(),
              confirmedBy: message.actor.userId,
              version: { increment: 1 },
            },
            include: DOC_INCLUDE,
          });
          await tx.statusHistory.create({
            data: {
              entityType: 'StockAdjustment',
              entityId: doc.id,
              fromStatus: 'DRAFT',
              toStatus: 'CONFIRMED',
              actorId: message.actor.userId,
            },
          });
          return { ok: true, doc: confirmed };
        },
      );

      if (!decision.ok) return decision;
      return { ok: true, adjustment: toAdjustmentSnapshot(decision.doc) };
    } catch (error) {
      // The engine threw INSIDE the transaction: everything rolls back and
      // the refusal is the typed answer.
      if (error instanceof InsufficientStockError) {
        return {
          ok: false,
          reason: 'insufficient_stock',
          shortages: error.reasons,
        };
      }
      if (error instanceof InvalidMovementError) {
        return { ok: false, reason: 'invalid_movement' };
      }
      throw error;
    }
  }

  async cancel(
    message: AdjustmentCancelMessage,
  ): Promise<AdjustmentCancelResponse> {
    try {
      const decision: CancelDecision = await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(LOCK_DOC_SQL, message.adjustmentId);
          const doc = await tx.stockAdjustment.findUnique({
            where: { id: message.adjustmentId },
            include: DOC_INCLUDE,
          });
          if (doc === null) return { ok: false, reason: 'not_found' };
          if (doc.status === 'CANCELLED') {
            // Idempotent: the desired end state is already reached, and a
            // second reversal must not be written.
            return { ok: true, doc };
          }

          if (doc.status === 'CONFIRMED') {
            // The ledger is append-only: cancelling a confirmed document
            // writes one reversal per applied movement (the engine derives
            // quantity, cost and type from each original).
            const movements = await tx.stockMovement.findMany({
              where: {
                sourceType: 'STOCK_ADJUSTMENT',
                sourceId: doc.id,
                reversalOfId: null,
              },
              select: { id: true, itemId: true, sourceLineId: true },
              orderBy: { id: 'asc' },
            });
            if (movements.length > 0) {
              await this.engine.apply(
                tx,
                movements.map((movement) => ({
                  itemId: movement.itemId,
                  type: 'ADJUSTMENT', // the engine forces the original's type
                  reversalOfId: movement.id,
                  sourceType: 'STOCK_ADJUSTMENT',
                  sourceId: doc.id,
                  sourceLineId: movement.sourceLineId,
                  seq: 1,
                  businessDate: doc.businessDate,
                  createdBy: message.actor.userId,
                })),
              );
            }
          }

          const cancelled = await tx.stockAdjustment.update({
            where: { id: doc.id },
            data: {
              status: 'CANCELLED',
              cancelledAt: new Date(),
              cancelledBy: message.actor.userId,
              ...(message.reason === undefined
                ? {}
                : { cancelReason: message.reason }),
              version: { increment: 1 },
            },
            include: DOC_INCLUDE,
          });
          await tx.statusHistory.create({
            data: {
              entityType: 'StockAdjustment',
              entityId: doc.id,
              fromStatus: doc.status,
              toStatus: 'CANCELLED',
              actorId: message.actor.userId,
              reason: message.reason ?? null,
            },
          });
          return { ok: true, doc: cancelled };
        },
      );

      if (!decision.ok) return decision;
      return { ok: true, adjustment: toAdjustmentSnapshot(decision.doc) };
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        return {
          ok: false,
          reason: 'insufficient_stock',
          shortages: error.reasons,
        };
      }
      if (error instanceof InvalidMovementError) {
        return { ok: false, reason: 'invalid_movement' };
      }
      throw error;
    }
  }

  async get(message: AdjustmentGetMessage): Promise<AdjustmentGetResponse> {
    const doc = await this.prisma.stockAdjustment.findUnique({
      where: { id: message.adjustmentId },
      include: DOC_INCLUDE,
    });
    if (doc === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, adjustment: toAdjustmentSnapshot(doc) };
  }

  async list(
    message: AdjustmentListMessage,
  ): Promise<AdjustmentListResponse> {
    const where: Prisma.StockAdjustmentWhereInput = {
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.status === undefined ? {} : { status: message.status }),
    };
    const [docs, total] = await Promise.all([
      this.prisma.stockAdjustment.findMany({
        where,
        include: DOC_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.stockAdjustment.count({ where }),
    ]);
    return {
      ok: true,
      adjustments: docs.map((doc) => toAdjustmentSnapshot(doc)),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
