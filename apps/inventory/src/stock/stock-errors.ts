/**
 * Typed refusals of the movement engine (docs/tasks/m2.md M2.3, M2.8).
 *
 * They throw INSIDE the caller's transaction, so a refusal rolls back every
 * movement of the batch: the ledger is all-or-nothing, the 13-flows.md rule.
 */

/** One item that cannot cover the requested outbound quantity. */
export interface StockShortage {
  itemId: string;
  /** The negative quantity the movement asked for, as a decimal string. */
  requested: string;
  /** The on-hand balance at the moment of the check. */
  available: string;
}

/**
 * `allowNegative = false` and the movement would take `on_hand` below zero.
 * The reasons carry exactly the shape of `inventory.movements-rejected.v1`
 * (12-events.md: itemId, requested, available), so M2.8 can publish them
 * without reshaping.
 */
export class InsufficientStockError extends Error {
  readonly reasons: StockShortage[];

  constructor(reasons: StockShortage[]) {
    super(
      `insufficient stock: ${reasons
        .map((reason) => `${reason.itemId} requested ${reason.requested}, available ${reason.available}`)
        .join('; ')}`,
    );
    this.name = 'InsufficientStockError';
    this.reasons = reasons;
  }
}

/**
 * The request itself is malformed (zero quantity, missing cost for an inbound,
 * unknown item, unknown original for a reversal, duplicated reversal). This is
 * a programming error of the caller, not a business answer.
 */
export class InvalidMovementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMovementError';
  }
}
