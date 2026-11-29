# ADR-024 — Stock movement engine: locking, idempotency, reversals (M2.3)

Status: accepted (M2.3).

## Context

M2.1 gave the tables, M2.2 the catalogue. M2.3 is the part that decides what a
movement *means*: the weighted average of docs/design/05-inventory.md, the
lock discipline that keeps two concurrent documents from losing each other's
stock, the idempotency that lets a redelivered message do nothing, and the
correction model (`reversalOfId`). Everything later — adjustments (M2.4),
reads and alerts (M2.5), the purchase and sales consumers (M2.8) — writes
through this one door.

## Decisions

**1. The arithmetic is a pure module; the engine is the transaction.**
`stock-math.ts` holds `nextBalance` / `movementValue` / `balanceValue` over
`decimal.js`, with no SQL and no Prisma. `stock-engine.ts` owns the locks, the
policy and the inserts. The split exists because the rules of the design are
the part most likely to be wrong and the cheapest to test: twelve unit tests
cover the three rules and the rounding widths without a database, and the
integration spec tests the orchestration.

**2. Balance rows are created first, then locked in ascending `itemId`.**
Rule 4 of the design asks for `SELECT ... FOR UPDATE` in ascending `itemId`
order to avoid deadlocks. The engine therefore: inserts a `stock_balances` row
per item of the batch (`ON CONFLICT DO NOTHING`), then runs ONE
`SELECT ... ORDER BY item_id FOR UPDATE` over all of them, and only then
computes. A single lock query in a fixed order is what makes two documents
that touch the same two items unable to deadlock.

**3. The idempotency key is derived, never passed.**
`{sourceType}:{sourceId}:{sourceLineId or -}:{seq}`, with `:REV` appended for a
reversal — the format is the design's. Callers supply the parts; the key is
computed by the engine so two producers cannot disagree about it. Uniqueness is
enforced by `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`:
zero returned rows means "already applied", the movement is skipped and the
in-memory balance is not advanced. Redelivery is therefore free, which is what
M2.8 needs from an at-least-once broker.

**4. A reversal carries neither quantity nor cost.**
The task and the design say a reversal is "the same type with the opposite
sign and `reversalOfId` set". Passing the negated quantity by hand invites the
one bug that matters (a reversal that does not mirror its original). The
engine loads the original, derives `-quantity` and `unitCostBase`, and refuses
an unknown original and an original that is itself a reversal. `quantity` is
optional on the request type for exactly this reason; for every other movement
it is required and must be non-zero with at most three fraction digits.

A second reversal of the same original is refused ONLY when it carries a
different key. The redelivery of a cancellation (an at-least-once broker
sending `purchase-invoice.cancelled` twice) derives the same `:REV` key, and
that must be a skip, not an error — otherwise the idempotency the ledger
promises would depend on the consumer's own dedupe. The check therefore
compares the existing reversal's key: equal → duplicate, skipped without
moving the balance; different → a genuine second reversal, refused.

**5. An outbound ignores the caller's cost instead of rejecting it.**
Rule 2 prices outbound at the current average. A caller that passes a cost for
an outbound is stating something the ledger will not honour; rather than fail
a legitimate retry (some consumers always send a cost), the engine ignores it
and stores the average it used. The stored `unitCostBase` is therefore always
the number the ledger actually applied.

**6. The negative policy rejects the whole batch.**
With `allowNegative = false`, an outbound that would take `on_hand` below zero
throws `InsufficientStockError` carrying `{ itemId, requested, available }` per
shortage — the exact data of `inventory.movements-rejected.v1`, so M2.8 will
publish it without reshaping. Because it throws inside the caller's
transaction, nothing of the batch is written: no "half a purchase invoice
posted". Items are checked in ascending `itemId` so the reported reasons are
deterministic.

**7. Rounding widths are the design's, applied at every write.**
Average `dec(18,6)`, movement value `dec(18,4)`, quantity `dec(18,3)`,
ROUND_HALF_UP (the global decimal.js configuration). The balance's `valueBase`
is recomputed as `round(onHand x avg, 4)` after each applied movement, so the
stored row satisfies `value = balance x average` exactly rather than
accumulating per-movement deltas.

**8. Movement ids are UUIDv7.**
`newEventId()` from the contracts library, the same generator as the events.
The column is a plain uuid PK; v7 keeps inserts roughly time-ordered, which
helps the `(itemId, occurredAt)` index stay compact.

## Consequences

- One code path for every stock change; a new document type only composes
  `StockMovementRequest`s.
- Two concurrent confirmations on the same item serialise on the balance row
  instead of losing an update — verified by the concurrency spec.
- Replaying a purchase invoice or a sales invoice is a no-op at the ledger
  level, independent of the consumer's own dedupe.
- The `inventory.stock-low` detection (M2.5) has the state it needs
  (`lowStockAlertedAt` is untouched here) but no event is published yet: M2.3
  stops at the ledger.
- `stock_adjustments` (M2.4) is a document on top of this engine, not a second
  writer of `stock_movements`.
