import { decimalOf } from '@bkdash/money';
import type { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import { InvalidMovementError, type StockShortage } from './stock-errors.js';
import { parseQuantity } from './stock-math.js';
import {
  StockEngine,
  idempotencyKeyOf,
  type StockMovementRequest,
} from './stock-engine.js';

/** `stock_movements.sourceType` of a sale (05-inventory.md). */
export const SALE_SOURCE_TYPE = 'SALES_INVOICE';

/** One invoice line as the sales event carries it. */
export interface InvoiceIssueLine {
  /** The invoice line — the movement's `sourceLineId`. */
  lineId: string;
  /** The order line whose hold this line consumes, when it came from one. */
  orderLineId: string | null;
  itemId: string;
  quantity: string;
}

export interface InvoiceIssueRequest {
  invoiceId: string;
  /** The order the invoice was written from; null for a direct sale. */
  orderId: string | null;
  /** The invoice date: the day the movements belong to. */
  businessDate: string;
  lines: InvoiceIssueLine[];
  createdBy?: string | null;
}

/** One movement the sale wrote, with the cost the engine found for it. */
export interface IssuedSaleLine {
  lineId: string;
  itemId: string;
  /** Signed like every movement: negative, because a sale takes stock out. */
  quantity: string;
  unitCostBase: string;
  valueBase: string;
}

export type InvoiceIssueResult =
  | {
      ok: true;
      lines: IssuedSaleLine[];
      /**
       * The movements already existed under the same keys: nothing was written
       * and `lines` were read back from the ledger.
       */
      replayed: boolean;
    }
  | { ok: false; reasons: StockShortage[] };

interface HoldRow {
  id: string;
  item_id: string;
  source_line_id: string;
  quantity: string;
  consumed_qty: string;
  released_qty: string;
}

interface BalanceRow {
  item_id: string;
  on_hand: string;
  reserved: string;
}

interface MovementRow {
  item_id: string;
  source_line_id: string | null;
  quantity: string;
  unit_cost_base: string;
  value_base: string;
}

/**
 * Issues the stock of a confirmed invoice (docs/tasks/m4.md M4.7.1, flow 1 of
 * 13-flows.md):
 *
 * - the order's reservations are locked first and the balances second, both in
 *   the orders `release()` and the engine already take, so an invoice, a
 *   cancellation and a new reservation of the same items never deadlock;
 * - **available** is `on_hand - reserved` PLUS what this order's own holds
 *   still cover: a hold is stock nobody else may buy, so it is not available
 *   to another invoice, and it is exactly what this invoice may sell;
 * - the covered part of each hold becomes `consumedQty` and leaves `reserved`,
 *   a hold that is fully used turns `COMPLETED`, and the uncovered remainder
 *   stays reserved (it is still promised to the rest of the order);
 * - the `SALE` movements go through the stock engine, so they are priced at
 *   the current weighted average and carry `balanceAfter`/`avgCostAfter`;
 * - a shortage is a BUSINESS answer carrying the reasons and writes nothing:
 *   the check runs before the first write, so a rejected invoice leaves the
 *   ledger, the balances and the holds exactly as they were;
 * - the movement keys (`SALES_INVOICE:{invoiceId}:{lineId}:1`) are the
 *   idempotency: a republished event finds them and re-answers from the ledger
 *   instead of selling the same goods twice.
 */
export class InvoiceIssueService {
  constructor(private readonly engine: StockEngine = new StockEngine()) {}

  async issue(
    tx: Prisma.TransactionClient,
    request: InvoiceIssueRequest,
  ): Promise<InvoiceIssueResult> {
    if (request.lines.length === 0) {
      throw new InvalidMovementError(
        `invoice ${request.invoiceId} carries no lines`,
      );
    }
    const lines = request.lines.map((line) => ({
      ...line,
      quantity: parseSaleQuantity(line.quantity),
    }));
    const itemIds = [...new Set(lines.map((line) => line.itemId))].sort();

    // The order's holds, before any balance: a cancellation releases holds in
    // the same order, so the two cannot deadlock.
    const holds =
      request.orderId === null
        ? []
        : await tx.$queryRawUnsafe<HoldRow[]>(
            `SELECT id, item_id, source_line_id,
                    quantity::text     AS quantity,
                    consumed_qty::text AS consumed_qty,
                    released_qty::text AS released_qty
               FROM stock_reservations
              WHERE source_id = $1::uuid
              ORDER BY id
                FOR UPDATE`,
            request.orderId,
          );

    // One balance row per item, created then locked in ASCENDING itemId: the
    // engine's rule 4, shared with reservations and adjustments.
    for (const itemId of itemIds) {
      await tx.$executeRawUnsafe(
        `INSERT INTO stock_balances (item_id) VALUES ($1::uuid)
         ON CONFLICT (item_id) DO NOTHING`,
        itemId,
      );
    }
    const balances = await tx.$queryRawUnsafe<BalanceRow[]>(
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
        `a balance row could not be locked for invoice ${request.invoiceId}`,
      );
    }

    // Read AFTER the locks: a redelivery that waited on them sees the first
    // delivery's committed movements and replays instead of selling again.
    const already = await tx.$queryRawUnsafe<MovementRow[]>(
      `SELECT item_id, source_line_id,
              quantity::text      AS quantity,
              unit_cost_base::text AS unit_cost_base,
              value_base::text    AS value_base
         FROM stock_movements
        WHERE source_type = 'SALES_INVOICE'
          AND source_id = $1::uuid
          AND reversal_of_id IS NULL
        ORDER BY id`,
      request.invoiceId,
    );
    if (already.length > 0) {
      return {
        ok: true,
        replayed: true,
        // The ledger stores its decimals padded (`-5.000`); the answer reads
        // the same as a freshly applied movement (`-5`).
        lines: already.map((row) => ({
          lineId: row.source_line_id ?? row.item_id,
          itemId: row.item_id,
          quantity: decimalOf(row.quantity).toString(),
          unitCostBase: decimalOf(row.unit_cost_base).toString(),
          valueBase: decimalOf(row.value_base).toString(),
        })),
      };
    }

    // What each hold still covers for its order line.
    const holdOfLine = new Map<string, { id: string }>();
    const remainingOfLine = new Map<string, Decimal>();
    for (const hold of holds) {
      holdOfLine.set(hold.source_line_id, { id: hold.id });
      remainingOfLine.set(
        hold.source_line_id,
        decimalOf(hold.quantity)
          .minus(decimalOf(hold.consumed_qty))
          .minus(decimalOf(hold.released_qty)),
      );
    }

    // Consume at most what the hold covers, line by line; the remainder is
    // paid for from the free stock below.
    const consumedOfLine = new Map<string, Decimal>();
    const consumedOfItem = new Map<string, Decimal>();
    for (const line of lines) {
      if (line.orderLineId === null) {
        continue;
      }
      const left = remainingOfLine.get(line.orderLineId);
      if (left === undefined || !left.gt(0)) {
        continue;
      }
      const take = line.quantity.lt(left) ? line.quantity : left;
      remainingOfLine.set(line.orderLineId, left.minus(take));
      consumedOfLine.set(
        line.orderLineId,
        (consumedOfLine.get(line.orderLineId) ?? decimalOf(0)).plus(take),
      );
      consumedOfItem.set(
        line.itemId,
        (consumedOfItem.get(line.itemId) ?? decimalOf(0)).plus(take),
      );
    }

    // Availability per item: what the invoice asks for, against the free
    // balance plus the holds it is about to consume. Checked for EVERY item,
    // whatever `allowNegative` says: a sale is goods leaving, not a material
    // the factory may run short of.
    const requestedOfItem = new Map<string, Decimal>();
    for (const line of lines) {
      requestedOfItem.set(
        line.itemId,
        (requestedOfItem.get(line.itemId) ?? decimalOf(0)).plus(line.quantity),
      );
    }
    const shortages: StockShortage[] = [];
    for (const row of balances) {
      const available = decimalOf(row.on_hand)
        .minus(decimalOf(row.reserved))
        .plus(consumedOfItem.get(row.item_id) ?? decimalOf(0));
      const requested = requestedOfItem.get(row.item_id) ?? decimalOf(0);
      if (requested.gt(available)) {
        shortages.push({
          itemId: row.item_id,
          requested: requested.toString(),
          available: available.toString(),
        });
      }
    }
    if (shortages.length > 0) {
      return { ok: false, reasons: shortages };
    }

    // Consumption: the hold keeps its history (`quantity` is never rewritten),
    // and a hold whose whole quantity is used completes itself.
    for (const [orderLineId, consumed] of consumedOfLine) {
      const hold = holdOfLine.get(orderLineId);
      if (hold === undefined) {
        continue;
      }
      await tx.$executeRawUnsafe(
        `UPDATE stock_reservations
            SET consumed_qty = consumed_qty + $2::numeric,
                status = CASE
                  WHEN consumed_qty + $2::numeric + released_qty >= quantity
                    THEN 'COMPLETED'::"ReservationStatus"
                  ELSE status
                END,
                completed_at = CASE
                  WHEN consumed_qty + $2::numeric + released_qty >= quantity
                    THEN now()
                  ELSE completed_at
                END
          WHERE id = $1::uuid`,
        hold.id,
        consumed.toString(),
      );
    }
    for (const [itemId, consumed] of consumedOfItem) {
      await tx.$executeRawUnsafe(
        `UPDATE stock_balances
            SET reserved = reserved - $2::numeric,
                version = version + 1
          WHERE item_id = $1::uuid`,
        itemId,
        consumed.toString(),
      );
    }

    // The engine prices each outbound at the current average and writes the
    // signed movement with its `balanceAfter`/`avgCostAfter`.
    const keyOfLine = new Map<string, string>();
    const requests: StockMovementRequest[] = lines.map((line) => {
      const movement: StockMovementRequest = {
        itemId: line.itemId,
        type: 'SALE',
        quantity: line.quantity.negated().toString(),
        sourceType: SALE_SOURCE_TYPE,
        sourceId: request.invoiceId,
        sourceLineId: line.lineId,
        seq: 1,
        businessDate: request.businessDate,
        createdBy: request.createdBy ?? null,
      };
      keyOfLine.set(idempotencyKeyOf(movement), line.lineId);
      return movement;
    });
    const result = await this.engine.apply(tx, requests);

    return {
      ok: true,
      replayed: false,
      lines: result.applied.map((movement) => ({
        lineId: keyOfLine.get(movement.idempotencyKey) ?? movement.itemId,
        itemId: movement.itemId,
        quantity: movement.quantity,
        unitCostBase: movement.unitCostBase,
        valueBase: movement.valueBase,
      })),
    };
  }
}

/**
 * A sale quantity is positive and follows the engine's dec(18,3) rules; zero
 * and negatives are caller errors, not business answers.
 */
function parseSaleQuantity(value: string): Decimal {
  const quantity = parseQuantity(value);
  if (!quantity.gt(0)) {
    throw new InvalidMovementError(
      `a sale quantity must be positive (got ${value})`,
    );
  }
  return quantity;
}
