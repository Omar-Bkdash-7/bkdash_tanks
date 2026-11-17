import {
  INVENTORY_STOCK_LOW_EVENT,
  makeEventEnvelope,
  newEventId,
} from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { decimalOf } from '@bkdash/money';
import type { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { MovementType, StockSourceType } from '../generated/prisma/enums.js';
import {
  InsufficientStockError,
  InvalidMovementError,
  type StockShortage,
} from './stock-errors.js';
import {
  balanceValue,
  movementValue,
  nextBalance,
  parseQuantity,
  parseUnitCost,
  type BalanceState,
} from './stock-math.js';

/**
 * One movement the caller wants applied. `quantity` is SIGNED (positive in,
 * negative out) and the idempotency key is derived from it — never passed:
 *
 *   `{sourceType}:{sourceId}:{sourceLineId or -}:{seq}` (+ `:REV` when
 *   `reversalOfId` is set), exactly the format of docs/design/05-inventory.md.
 *
 * A reversal passes ONLY `reversalOfId`: the quantity is the negation of the
 * original and the cost is the original's, so a caller cannot get either
 * wrong. `unitCostBase` is required for an inbound movement and ignored for an
 * outbound (rule 2 prices it at the current average).
 */
export interface StockMovementRequest {
  itemId: string;
  type: MovementType;
  /** Omitted on a reversal: the original dictates the negation of its own. */
  quantity?: string;
  unitCostBase?: string;
  sourceType: StockSourceType;
  sourceId: string;
  sourceLineId?: string | null;
  /** Position of this movement inside its source line, from 1. */
  seq: number;
  businessDate: string | Date;
  note?: string | null;
  createdBy?: string | null;
  reversalOfId?: string | null;
}

/** One row the engine wrote, with the values it computed. */
export interface AppliedMovement {
  id: string;
  itemId: string;
  type: MovementType;
  quantity: string;
  unitCostBase: string;
  valueBase: string;
  balanceAfter: string;
  avgCostAfter: string;
  idempotencyKey: string;
  reversalOfId: string | null;
}

export interface ApplyResult {
  applied: AppliedMovement[];
  /** Idempotency keys that already existed — nothing was written for them. */
  skipped: string[];
}

/** The derived key of a movement (`:REV` marks a reversal). */
export function idempotencyKeyOf(request: {
  sourceType: string;
  sourceId: string;
  sourceLineId?: string | null;
  seq: number;
  reversalOfId?: string | null;
}): string {
  const base = `${request.sourceType}:${request.sourceId}:${
    request.sourceLineId ?? '-'
  }:${request.seq}`;
  return request.reversalOfId ? `${base}:REV` : base;
}

interface PreparedMovement {
  itemId: string;
  type: MovementType;
  quantity: Decimal;
  unitCost?: Decimal;
  sourceType: StockSourceType;
  sourceId: string;
  sourceLineId: string | null;
  seq: number;
  businessDate: string;
  note: string | null;
  createdBy: string | null;
  reversalOfId: string | null;
  key: string;
  reversing: boolean;
  /** Its exact key is already in the ledger: skip, change no balance. */
  duplicate: boolean;
}

interface BalanceRow {
  item_id: string;
  on_hand: string;
  avg_cost_base: string;
  low_stock_alerted_at: string | null;
}

const INSERT_MOVEMENT_SQL = `
INSERT INTO stock_movements
  (id, item_id, type, quantity, unit_cost_base, value_base, balance_after,
   avg_cost_after, source_type, source_id, source_line_id, idempotency_key,
   reversal_of_id, business_date, note, created_by)
VALUES
  ($1::uuid, $2::uuid, $3::"MovementType", $4::numeric, $5::numeric,
   $6::numeric, $7::numeric, $8::numeric, $9::"StockSourceType", $10::uuid,
   $11::uuid, $12::varchar, $13::uuid, $14::date, $15::text, $16::uuid)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING id
`.trim();

/** `YYYY-MM-DD` in UTC — `business_date` is a DATE column. */
function businessDateOf(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidMovementError(`invalid businessDate: ${String(value)}`);
  }
  return date.toISOString().slice(0, 10);
}

function prepare(request: StockMovementRequest): PreparedMovement {
  if (!Number.isInteger(request.seq) || request.seq < 1) {
    throw new InvalidMovementError(
      `seq must be a positive integer (got ${String(request.seq)})`,
    );
  }
  const reversing = Boolean(request.reversalOfId);
  // A reversal's quantity and cost come from the original (resolveReversals),
  // so the caller passes neither.
  let quantity = decimalOf('0');
  if (!reversing) {
    if (request.quantity === undefined) {
      throw new InvalidMovementError(
        `a movement needs a quantity (${request.itemId})`,
      );
    }
    try {
      quantity = parseQuantity(request.quantity);
    } catch (error) {
      throw new InvalidMovementError(
        `invalid quantity for ${request.itemId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  let unitCost: Decimal | undefined;
  if (request.unitCostBase !== undefined) {
    try {
      unitCost = parseUnitCost(request.unitCostBase);
    } catch (error) {
      throw new InvalidMovementError(
        `invalid unitCostBase for ${request.itemId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  // A reversal takes the original's cost; an outbound takes the average.
  if (!reversing && quantity.isPositive() && unitCost === undefined) {
    throw new InvalidMovementError(
      `an inbound movement needs unitCostBase (${request.itemId})`,
    );
  }

  const key = idempotencyKeyOf(request);
  if (key.length > 160) {
    throw new InvalidMovementError(`idempotency key too long: ${key}`);
  }

  return {
    itemId: request.itemId,
    type: request.type,
    quantity,
    ...(unitCost === undefined ? {} : { unitCost }),
    sourceType: request.sourceType,
    sourceId: request.sourceId,
    sourceLineId: request.sourceLineId ?? null,
    seq: request.seq,
    businessDate: businessDateOf(request.businessDate),
    note: request.note ?? null,
    createdBy: request.createdBy ?? null,
    reversalOfId: request.reversalOfId ?? null,
    key,
    reversing,
    duplicate: false,
  };
}

/**
 * The stock movement engine (docs/tasks/m2.md M2.3, docs/design/05-inventory.md
 * "Weighted average and balance locking").
 *
 * `apply(tx, movements)` runs INSIDE the caller's transaction and is
 * all-or-nothing:
 *
 * - balance rows are created if missing and locked with `SELECT ... FOR UPDATE`
 *   in ASCENDING `itemId` order (rule 4 — the deadlock-free order every caller
 *   shares);
 * - the weighted average follows rules 1 to 3 through the pure helpers of
 *   `stock-math.ts`;
 * - an item with `allowNegative = false` refuses to go below zero: the batch is
 *   rejected with the reasons of `inventory.movements-rejected.v1`, and the
 *   rollback leaves the ledger untouched;
 * - the unique `idempotencyKey` is the idempotency: a movement whose key exists
 *   is skipped and changes no balance, so redelivering a message is free;
 * - every row stores `balanceAfter` and `avgCostAfter`, and a correction is a
 *   new row pointing at its original through `reversalOfId`.
 */
export class StockEngine {
  /**
   * The outbox is stateless, so the default is a working instance: every
   * writer (an adjustment confirmation, a purchase consumer) gets the
   * low-stock alert without having to remember to wire it.
   */
  constructor(private readonly outbox: OutboxService = new OutboxService()) {}

  async apply(
    tx: Prisma.TransactionClient,
    requests: StockMovementRequest[],
  ): Promise<ApplyResult> {
    const prepared = requests.map((request) => prepare(request));
    if (prepared.length === 0) {
      return { applied: [], skipped: [] };
    }

    await this.resolveReversals(tx, prepared);
    await this.ensureBalances(tx, prepared);

    const itemIds = [...new Set(prepared.map((movement) => movement.itemId))];
    const locked = await this.lockBalances(tx, itemIds);
    const states = new Map<string, BalanceState>();
    const alertedAt = new Map<string, Date | null>();
    for (const row of locked) {
      states.set(row.item_id, {
        onHand: decimalOf(row.on_hand),
        avgCost: decimalOf(row.avg_cost_base),
      });
      alertedAt.set(
        row.item_id,
        row.low_stock_alerted_at === null
          ? null
          : new Date(row.low_stock_alerted_at),
      );
    }

    const items = await tx.item.findMany({
      where: { id: { in: itemIds } },
      select: {
        id: true,
        sku: true,
        allowNegative: true,
        minStockLevel: true,
      },
    });
    const itemsById = new Map(items.map((item) => [item.id, item]));
    for (const itemId of itemIds) {
      if (!itemsById.has(itemId)) {
        throw new InvalidMovementError(`unknown item: ${itemId}`);
      }
    }

    // Per item, in request order; items in ascending id order (the lock order).
    const byItem = new Map<string, PreparedMovement[]>();
    for (const movement of prepared) {
      const list = byItem.get(movement.itemId) ?? [];
      list.push(movement);
      byItem.set(movement.itemId, list);
    }

    const applied: AppliedMovement[] = [];
    const skipped: string[] = [];
    const shortages: StockShortage[] = [];
    const occurredAt = new Date();

    for (const itemId of [...byItem.keys()].sort()) {
      let state = states.get(itemId);
      if (state === undefined) {
        throw new InvalidMovementError(`missing balance row for ${itemId}`);
      }
      let dirty = false;
      let lastMovementId: string | undefined;

      for (const movement of byItem.get(itemId) ?? []) {
        // A reversal whose exact key already exists: this is the redelivery of
        // a cancellation we applied before, so it is skipped like any other
        // duplicate instead of being refused as a second reversal.
        if (movement.duplicate) {
          skipped.push(movement.key);
          continue;
        }

        // Rule 2: an outbound is priced at the current average; every other
        // movement carries an explicit cost (inbound cost or original cost).
        const unitCost =
          !movement.reversing && movement.quantity.isNegative()
            ? state.avgCost
            : movement.unitCost;
        if (unitCost === undefined) {
          throw new InvalidMovementError(
            `no cost available for ${movement.key}`,
          );
        }

        const next = nextBalance(state, movement.quantity, unitCost, movement.reversing);
        if (itemsById.get(itemId)?.allowNegative === false && next.onHand.lt(0)) {
          shortages.push({
            itemId,
            requested: movement.quantity.toString(),
            available: state.onHand.toString(),
          });
          break; // the rest of this item's movements are moot
        }

        const id = newEventId();
        const value = movementValue(movement.quantity, unitCost);
        const inserted = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          INSERT_MOVEMENT_SQL,
          id,
          itemId,
          movement.type,
          movement.quantity.toString(),
          unitCost.toString(),
          value.toString(),
          next.onHand.toString(),
          next.avgCost.toString(),
          movement.sourceType,
          movement.sourceId,
          movement.sourceLineId,
          movement.key,
          movement.reversalOfId,
          movement.businessDate,
          movement.note,
          movement.createdBy,
        );

        if (inserted.length === 0) {
          // The unique key already exists: this exact movement was applied
          // before, so the balance must not move again.
          skipped.push(movement.key);
          continue;
        }

        state = next;
        dirty = true;
        lastMovementId = id;
        applied.push({
          id,
          itemId,
          type: movement.type,
          quantity: movement.quantity.toString(),
          unitCostBase: unitCost.toString(),
          valueBase: value.toString(),
          balanceAfter: next.onHand.toString(),
          avgCostAfter: next.avgCost.toString(),
          idempotencyKey: movement.key,
          reversalOfId: movement.reversalOfId,
        });
      }

      if (dirty) {
        const item = itemsById.get(itemId)!;
        const minStock =
          item.minStockLevel === null
            ? null
            : decimalOf(item.minStockLevel.toString());
        const low = minStock !== null && state.onHand.lt(minStock);
        const before = alertedAt.get(itemId) ?? null;
        // Rule 5: one alert per crossing, cleared once the balance recovers.
        const after = low ? (before ?? occurredAt) : null;

        await tx.$executeRawUnsafe(
          `UPDATE stock_balances
              SET on_hand = $2::numeric, avg_cost_base = $3::numeric,
                  value_base = $4::numeric, last_movement_at = $5::timestamptz,
                  low_stock_alerted_at = $6::timestamptz,
                  version = version + 1
            WHERE item_id = $1::uuid`,
          itemId,
          state.onHand.toString(),
          state.avgCost.toString(),
          balanceValue(state).toString(),
          occurredAt.toISOString(),
          after === null ? null : after.toISOString(),
        );

        if (low && before === null && minStock !== null) {
          // In the same transaction as the movement (docs/design/13-flows.md):
          // the alert cannot exist without the stock change that caused it.
          await this.outbox.add(
            tx,
            makeEventEnvelope({
              type: INVENTORY_STOCK_LOW_EVENT,
              version: 1,
              producer: 'inventory',
              occurredAt: occurredAt.toISOString(),
              correlationId: lastMovementId ?? newEventId(),
              ...(lastMovementId === undefined
                ? {}
                : { causationId: lastMovementId }),
              actor: {},
              data: {
                itemId,
                sku: item.sku,
                onHand: state.onHand.toString(),
                minStockLevel: minStock.toString(),
              },
            }),
            { aggregateType: 'StockBalance', aggregateId: itemId },
          );
        }
      }
    }

    // One typed refusal for the whole batch: the caller (M2.8) publishes it as
    // inventory.movements-rejected and the transaction rolls back untouched.
    if (shortages.length > 0) {
      throw new InsufficientStockError(shortages);
    }

    return { applied, skipped };
  }

  /**
   * A reversal carries no quantity, cost or even type of its own: all three
   * come from the original, which must exist, must not be a reversal itself,
   * and must not have been reversed already.
   *
   * The originals are locked (`SELECT ... FOR UPDATE`, ascending id) BEFORE
   * their reversals are read: two concurrent cancellations of the same
   * movement with different keys must not both pass the "not reversed yet"
   * check and both apply. Under the lock, the second transaction reads the
   * first one's reversal row and is refused — or skips it, when it is the
   * same key redelivered.
   */
  private async resolveReversals(
    tx: Prisma.TransactionClient,
    prepared: PreparedMovement[],
  ): Promise<void> {
    const reversals = prepared.filter((movement) => movement.reversing);
    if (reversals.length === 0) {
      return;
    }
    const originalIds = [
      ...new Set(reversals.map((movement) => movement.reversalOfId!)),
    ].sort();
    await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM stock_movements
        WHERE id = ANY($1::uuid[])
        ORDER BY id
          FOR UPDATE`,
      originalIds,
    );
    const originals = await tx.stockMovement.findMany({
      where: { id: { in: originalIds } },
      select: {
        id: true,
        itemId: true,
        type: true,
        quantity: true,
        unitCostBase: true,
        reversalOfId: true,
      },
    });
    const byId = new Map(originals.map((original) => [original.id, original]));
    const reversed = await tx.stockMovement.findMany({
      where: {
        reversalOfId: { in: originals.map((original) => original.id) },
      },
      select: { reversalOfId: true, idempotencyKey: true },
    });
    // original id -> the key of the reversal that already points at it —
    // from the committed ledger, or from a reversal resolved earlier in this
    // same batch (so a second, different-key reversal inside the batch is
    // refused by the same check that guards the ledger).
    const reversedBy = new Map<string, string>();
    for (const row of reversed) {
      if (row.reversalOfId !== null) {
        reversedBy.set(row.reversalOfId, row.idempotencyKey);
      }
    }

    for (const movement of reversals) {
      const original = byId.get(movement.reversalOfId!);
      if (original === undefined) {
        throw new InvalidMovementError(
          `reversalOfId ${movement.reversalOfId} does not exist`,
        );
      }
      if (original.reversalOfId !== null) {
        throw new InvalidMovementError(
          `cannot reverse a reversal (${original.id})`,
        );
      }
      // The original dictates the item, the type, the sign and the cost
      // (05-inventory.md: "A reversal has the same type with the opposite
      // sign" — the caller's `type` field is ignored on a reversal).
      movement.itemId = original.itemId;
      movement.type = original.type;
      movement.quantity = decimalOf(original.quantity.toString()).negated();
      movement.unitCost = decimalOf(original.unitCostBase.toString());

      const existingKey = reversedBy.get(original.id);
      if (existingKey === undefined) {
        // First resolution for this original — but another reversal of it,
        // with a different key, may still follow later in THIS batch. Seed
        // the map so that one is refused by the same check below.
        reversedBy.set(original.id, movement.key);
        continue;
      }
      if (existingKey === movement.key) {
        // The SAME reversal, redelivered (an at-least-once cancellation): the
        // unique key makes it a no-op — never an "already reversed" refusal.
        movement.duplicate = true;
        continue;
      }
      throw new InvalidMovementError(
        `movement ${original.id} was already reversed`,
      );
    }
  }

  /**
   * One balance row per item — created on first touch, before the lock, in
   * ascending `itemId`: two first-touch batches insert in the same order the
   * lock takes (rule 4 again — the inserts wait on each other, and an
   * arbitrary order could deadlock two of them).
   */
  private async ensureBalances(
    tx: Prisma.TransactionClient,
    prepared: PreparedMovement[],
  ): Promise<void> {
    const itemIds = [...new Set(prepared.map((m) => m.itemId))].sort();
    for (const itemId of itemIds) {
      await tx.$executeRawUnsafe(
        `INSERT INTO stock_balances (item_id) VALUES ($1::uuid)
         ON CONFLICT (item_id) DO NOTHING`,
        itemId,
      );
    }
  }

  /** Rule 4: every balance row of the batch, locked in ascending `itemId`. */
  private async lockBalances(
    tx: Prisma.TransactionClient,
    itemIds: string[],
  ): Promise<BalanceRow[]> {
    const rows = await tx.$queryRawUnsafe<BalanceRow[]>(
      `SELECT item_id,
              on_hand::text               AS on_hand,
              avg_cost_base::text         AS avg_cost_base,
              low_stock_alerted_at::text  AS low_stock_alerted_at
         FROM stock_balances
        WHERE item_id = ANY($1::uuid[])
        ORDER BY item_id
          FOR UPDATE`,
      itemIds,
    );
    if (rows.length !== itemIds.length) {
      throw new InvalidMovementError(
        'a balance row could not be locked for every item of the batch',
      );
    }
    return rows;
  }
}
