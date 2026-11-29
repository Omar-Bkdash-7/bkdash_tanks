# ADR-046 — Inventory issues a confirmed invoice (M4.7.1)

Status: accepted (M4.7.1, docs/tasks/m4.md)
Depends on ADR-044 (reservations), ADR-045 (invoices and the credit limit).

## Context

An invoice is a promise until inventory takes the goods out. M4.6 leaves the
invoice in `CONFIRMING` and publishes `sales.invoice.submitted.v1`; this task
is inventory's half of flow 1 of 13-flows.md: lock the balances, check
availability (consuming the order's hold when the invoice came from one),
write `SALE` movements at the current average cost, and answer
`inventory.movements-applied.v1` (with the costs) or
`inventory.movements-rejected.v1` (with the reasons), with no partial effects.

Two constraints shape the design. `inventory.sales` is one queue per
(consumer, producer) pair (12-events.md, `setupTopology`), so orders (M4.5) and
invoices must be handled by the *same* consumer — two consumers on one queue
would be competing consumers and each would silently drop the other's events.
And a hold already promised the goods to this order: the invoice must be able
to sell what its own hold covers, while another invoice must not be able to
sell it.

## Decision

1. **One sales consumer for both event families.** `sales-order.consumer.ts`
   becomes `sales.consumer.ts` / `SalesConsumer`, still on `inventory.sales`
   with consumer name `inventory-sales-order` (the value already stored in
   `processed_messages`, so no history is orphaned). It answers
   `sales.order.confirmed`, `sales.order.cancelled` and
   `sales.invoice.submitted`; the two order paths are unchanged.

2. **Availability counts the invoice's own hold.** For each item the service
   computes `available = on_hand - reserved + consumed`, where `consumed` is
   the part of this order's holds that this invoice is about to use. A hold is
   stock nobody else may buy, so it is invisible to other invoices; the invoice
   that the hold belongs to may sell it. The check is `requested <=
   available`, per item (two lines of one item ask for the sum), and it runs
   for every item regardless of `allowNegative`: a sale is goods leaving, not a
   material the factory may run short of.

3. **The hold is consumed, not released.** Per order line the service takes
   `min(invoiceLineQty, quantity - consumedQty - releasedQty)` from the hold:
   it adds to `consumedQty`, subtracts the same amount from
   `stock_balances.reserved`, and completes the row (`status = COMPLETED`,
   `completedAt`) once `consumedQty + releasedQty` reaches `quantity`
   (05-inventory.md's "remaining reservation"). The uncovered remainder stays
   `ACTIVE` and `reserved`: it is still promised to the rest of the order. The
   quantity column is never rewritten, so a cancellation after a partial
   invoice releases only what is left (M4.5 `release` already reads it that
   way).

4. **Lock order: holds, then balances — and the duplicate check after both.**
   The order's reservation rows are locked first (`ORDER BY id FOR UPDATE`,
   the order `release()` already takes), then the balance rows in ascending
   `itemId` (the engine's rule 4). The engine never takes reservation locks, so
   the two orders of acquisition cannot cycle. The "have these movements
   already been written?" read happens **after** the locks: a second delivery
   that waited on them sees the first one's committed ledger rows and replays,
   which is what makes a republished event safe even when it arrives as a new
   message id.

5. **A shortage is decided before the first write.** The availability check
   runs before any reservation or balance update, and the service returns the
   reasons instead of throwing. The consumer writes
   `inventory.movements-rejected.v1` in the same transaction and acks; nothing
   was written, so the balances and the holds are exactly as they were. The
   engine's own `InsufficientStockError` is not caught here — with
   `available <= on_hand`, a passing check means the engine cannot go below
   zero.

6. **Movements carry the engine's key, one per invoice line.**
   `SALES_INVOICE:{invoiceId}:{lineId}:1` (`sourceLineId` = the invoice line),
   type `SALE`, quantity negative, `unitCostBase` = the current weighted
   average (the engine prices outbound itself), `businessDate` = the invoice
   date, `createdBy` = the actor of the sales event. The engine writes
   `balanceAfter`/`avgCostAfter`, and the low-stock alert keeps working with
   no extra code here.

7. **The reply is the costs, signed, and a replay answers again from the
   ledger.** `inventory.movements-applied.v1` carries
   `sourceType = SALES_INVOICE`, `sourceId = invoiceId`, and per line
   `{lineId, itemId, quantity (negative), unitCostBase, valueBase}` with
   `totalValueBase` their sum (negative), so M4.7.2 can set `unitCostBase` and
   `cogsBase` without re-reading inventory. When every movement already exists,
   nothing is written and the same answer is rebuilt from the ledger rows —
   M4.7.2's monitor republishes a stuck invoice under a new event id and still
   gets an answer, while the goods are taken exactly once. Decimals are
   normalised (`-5.000` → `-5`) so both paths answer identically.

## Consequences

- The movement key, not the invoice's own `idempotencyKey`, is inventory's
  idempotency: `processed_messages` covers a redelivery of the same event,
  the unique key covers a new event for the same invoice, and neither depends
  on the event id.
- A replayed answer is a second `movements-applied` for the same invoice, so
  M4.7.2 must treat the reply idempotently (it already must: the broker is
  at-least-once).
- Inventory still does not know the currency of a sale: `unitCostBase` and
  `valueBase` are in base currency, which is what the ledger and `cogsBase`
  use.
- The invoice handler trusts the invoice's quantities exactly as sent; sales
  owns the arithmetic that produced them and `invoicedQty` (ADR-045).
- A rejected invoice leaves its hold `ACTIVE`: stock stays promised to an
  order whose invoice will be rejected in M4.7.2, and that task's cleanup (or
  a later cancellation) is what frees it.
