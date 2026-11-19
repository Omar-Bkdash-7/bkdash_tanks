import { newEventId } from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  InvalidMovementError,
  type StockShortage,
} from './stock-errors.js';
import { parseQuantity } from './stock-math.js';

/** The only reservation source in v1 (05-inventory.md `stock_reservations`). */
export const RESERVATION_SOURCE_TYPE = 'SALES_ORDER';

/** One order line asking for stock. */
export interface ReservationLine {
  lineId: string;
  itemId: string;
  quantity: string;
}

/** What the reservation actually held. */
export interface ReservedLine {
  lineId: string;
  quantity: string;
}

export interface ReserveResult {
  applied: ReservedLine[];
  /** Short items (empty when every line was covered). */
  shortages: StockShortage[];
}

/**
 * The idempotency key of one order line's hold, in the shape of
 * 05-inventory.md: `{sourceType}:{sourceId}:{sourceLineId}:{seq}`. It makes a
 * redelivered `sales.order.confirmed` a no-op instead of a second hold.
 */
export function reservationKeyOf(orderId: string, lineId: string): string {
  return `${RESERVATION_SOURCE_TYPE}:${orderId}:${lineId}:1`;
}

/**
 * Holds stock for a confirmed sales order (docs/tasks/m4.md M4.5).
 *
 * A reservation never moves `on_hand`: it raises `stock_balances.reserved`,
 * and *available* is `on_hand - reserved` (05-inventory.md). Both methods run
 * INSIDE the consumer's transaction, so the hold and the reply event commit or
 * roll back together.
 *
 * Locking follows the engine's rule 4 — balance rows in ASCENDING `itemId`
 * order — so a reservation and a movement of the same items never deadlock,
 * and two orders racing for the last unit are serialised: the second one sees
 * the first one's `reserved` and is short.
 */
export class ReservationsService {
  /**
   * Reserves every line of the order, all-or-nothing. A short item means
   * nothing is held for ANY line: the caller publishes
   * `inventory.reservation-rejected.v1` with the reasons and the order stays
   * confirmed but unreserved (`reservationStatus = FAILED`).
   */
  async reserve(
    tx: Prisma.TransactionClient,
    orderId: string,
    lines: ReservationLine[],
  ): Promise<ReserveResult> {
    const prepared = lines.map((line) => ({
      ...line,
      quantity: parseReservationQuantity(line.quantity),
    }));
    if (prepared.length === 0) {
      throw new InvalidMovementError(
        `order ${orderId} asked for no reservation lines`,
      );
    }

    // A redelivery of the same order holds nothing new. Per line, because an
    // order that gained a line would still reserve the new one.
    const existing = await tx.stockReservation.findMany({
      where: {
        idempotencyKey: {
          in: prepared.map((line) => reservationKeyOf(orderId, line.lineId)),
        },
      },
      select: { idempotencyKey: true },
    });
    const held = new Set(existing.map((row) => row.idempotencyKey));
    const pending = prepared.filter(
      (line) => !held.has(reservationKeyOf(orderId, line.lineId)),
    );
    if (pending.length === 0) {
      return { applied: [], shortages: [] };
    }

    // Availability is checked per ITEM: two lines of the same item ask for the
    // sum, not for the quantity of each.
    const requested = new Map<string, Decimal>();
    for (const line of pending) {
      requested.set(
        line.itemId,
        (requested.get(line.itemId) ?? decimalOf('0')).plus(line.quantity),
      );
    }
    const itemIds = [...requested.keys()].sort();
    for (const itemId of itemIds) {
      await tx.$executeRawUnsafe(
        `INSERT INTO stock_balances (item_id) VALUES ($1::uuid)
         ON CONFLICT (item_id) DO NOTHING`,
        itemId,
      );
    }
    const balances = await tx.$queryRawUnsafe<
      Array<{ item_id: string; on_hand: string; reserved: string }>
    >(
      `SELECT item_id,
              on_hand::text  AS on_hand,
              reserved::text AS reserved
         FROM stock_balances
        WHERE item_id = ANY($1::uuid[])
        ORDER BY item_id
          FOR UPDATE`,
      itemIds,
    );
    if (balances.length !== itemIds.length) {
      throw new InvalidMovementError(
        `a balance row could not be locked for order ${orderId}`,
      );
    }

    const shortages: StockShortage[] = [];
    for (const row of balances) {
      const available = decimalOf(row.on_hand).minus(decimalOf(row.reserved));
      const wanted = requested.get(row.item_id)!;
      if (wanted.gt(available)) {
        shortages.push({
          itemId: row.item_id,
          requested: wanted.toString(),
          available: available.toString(),
        });
      }
    }
    if (shortages.length > 0) {
      // Nothing is written: the whole order is refused, not just the short
      // line, so a partially held order can never exist.
      return { applied: [], shortages };
    }

    const applied: ReservedLine[] = [];
    for (const line of pending) {
      const inserted = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO stock_reservations
           (id, item_id, quantity, status, source_type, source_id,
            source_line_id, idempotency_key, reserved_at)
         VALUES ($1::uuid, $2::uuid, $3::numeric, 'ACTIVE', $4, $5::uuid,
                 $6::uuid, $7, now())
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        newEventId(),
        line.itemId,
        line.quantity.toString(),
        RESERVATION_SOURCE_TYPE,
        orderId,
        line.lineId,
        reservationKeyOf(orderId, line.lineId),
      );
      if (inserted.length === 0) {
        continue; // Held by an earlier delivery under the same key.
      }
      await tx.$executeRawUnsafe(
        `UPDATE stock_balances
            SET reserved = reserved + $2::numeric,
                version = version + 1
          WHERE item_id = $1::uuid`,
        line.itemId,
        line.quantity.toString(),
      );
      applied.push({ lineId: line.lineId, quantity: line.quantity.toString() });
    }

    return { applied, shortages: [] };
  }

  /**
   * Releases whatever the order still holds and completes its reservation
   * rows. The released quantity is `quantity - consumedQty - releasedQty`
   * (05-inventory.md), so a hold that a future invoice already consumed is
   * released only for the rest. Releasing twice finds no ACTIVE row and is a
   * no-op — a redelivered cancellation restores availability exactly once.
   */
  async release(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<ReservedLine[]> {
    const rows = await tx.$queryRawUnsafe<
      Array<{
        id: string;
        item_id: string;
        source_line_id: string;
        quantity: string;
        consumed_qty: string;
        released_qty: string;
      }>
    >(
      `SELECT id,
              item_id,
              source_line_id,
              quantity::text     AS quantity,
              consumed_qty::text AS consumed_qty,
              released_qty::text AS released_qty
         FROM stock_reservations
        WHERE source_id = $1::uuid
          AND status = 'ACTIVE'
        ORDER BY id
          FOR UPDATE`,
      orderId,
    );
    if (rows.length === 0) {
      return [];
    }

    const perItem = new Map<string, Decimal>();
    const released: ReservedLine[] = [];
    for (const row of rows) {
      const remaining = decimalOf(row.quantity)
        .minus(decimalOf(row.consumed_qty))
        .minus(decimalOf(row.released_qty));
      if (remaining.isNegative()) {
        throw new InvalidMovementError(
          `reservation ${row.id} is over-consumed: ${remaining.toString()}`,
        );
      }
      perItem.set(
        row.item_id,
        (perItem.get(row.item_id) ?? decimalOf('0')).plus(remaining),
      );
      released.push({
        lineId: row.source_line_id,
        quantity: remaining.toString(),
      });
    }

    const itemIds = [...perItem.keys()].sort();
    await tx.$queryRawUnsafe<Array<{ item_id: string }>>(
      `SELECT item_id FROM stock_balances
        WHERE item_id = ANY($1::uuid[])
        ORDER BY item_id
          FOR UPDATE`,
      itemIds,
    );
    for (const itemId of itemIds) {
      const quantity = perItem.get(itemId)!;
      if (quantity.isZero()) continue;
      await tx.$executeRawUnsafe(
        `UPDATE stock_balances
            SET reserved = reserved - $2::numeric,
                version = version + 1
          WHERE item_id = $1::uuid`,
        itemId,
        quantity.toString(),
      );
    }
    await tx.$executeRawUnsafe(
      `UPDATE stock_reservations
          SET released_qty = quantity,
              status = 'COMPLETED',
              completed_at = now()
        WHERE source_id = $1::uuid
          AND status = 'ACTIVE'`,
      orderId,
    );

    return released;
  }
}

/** A hold is a positive quantity with the engine's dec(18,3) rules. */
function parseReservationQuantity(value: string): Decimal {
  const quantity = parseQuantity(value);
  if (quantity.isNegative()) {
    throw new InvalidMovementError(
      `a reservation quantity must be positive (got ${value})`,
    );
  }
  return quantity;
}
