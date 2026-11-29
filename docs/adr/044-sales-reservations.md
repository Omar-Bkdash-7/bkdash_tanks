# ADR-044 — Reservations for confirmed sales orders (M4.5)

Status: accepted (M4.5, docs/tasks/m4.md)
Supersedes: nothing. Depends on ADR-041 (events), ADR-043 (orders).

## Context

A confirmed order promises stock that nobody has taken off the shelf yet. The
sale itself happens later, at the invoice (M4.6), so between the two the goods
must be **held**: sellable to this order, invisible to the next one. The
design already has the table for it (`stock_reservations`,
05-inventory.md) and the events (`sales.order.confirmed`,
`sales.order.cancelled`, `inventory.reservation-applied`, `-rejected`,
12-events.md); M4.5 is the saga that connects them.

The verification asked for one hard case: two orders for the **last unit**,
exactly one succeeds.

## Decision

1. **A reservation never touches `on_hand`.** It raises
   `stock_balances.reserved`, and availability is `on_hand - reserved`
   (05-inventory.md, "Available = onHand - reserved"). Nothing is written to
   `stock_movements`, because no stock left the building — the invoice will
   consume the hold with a `SALE` movement (M4.6).

2. **All-or-nothing per order.** `ReservationsService.reserve` locks every
   balance row of the order in ASCENDING `itemId` (the engine's rule 4, so a
   reservation and a movement of the same items never deadlock), sums the
   requested quantity **per item** and, if any item is short, writes nothing
   for ANY line. A partially held order is worse than a refused one: the staff
   retry screen would offer no sane next step.

3. **The last-unit race is settled by the row lock, not by a check.** Two
   concurrent orders both read `on_hand = 1, reserved = 0`, but only one holds
   the `FOR UPDATE` lock at a time; the second one re-reads `reserved = 1` and
   is refused with `available: "0"`. The test runs the two transactions
   concurrently and asserts one winner, one rejection and exactly one ACTIVE
   row.

4. **Idempotency is the unique key** (`SALES_ORDER:{orderId}:{lineId}:1`,
   05-inventory.md's format), backed by `processed_messages` on the consumer.
   A redelivered event with the same id is skipped; a NEW event id carrying the
   same order holds nothing new, because the key already exists. An order that
   gained a line would still reserve the new one — the check is per line.

5. **Cancellation releases the remainder.** `release` locks the order's ACTIVE
   rows, takes `quantity - consumedQty - releasedQty` (05-inventory.md's
   "Remaining reservation"), decrements `reserved` by exactly that, and
   completes the rows (`releasedQty = quantity`, status COMPLETED). A second
   delivery finds no ACTIVE row: availability is restored once.

6. **A short order is an answer, not a failure.** The consumer acks it and
   publishes `inventory.reservation-rejected.v1` with
   `{itemId, requested, available}` per short item. Retrying the same event
   would find the same balance, so a retry loop would only burn attempts.

7. **Sales records the answer on the order.** `confirm` sets
   `reservationStatus = PENDING`; `reservation-applied` flips it to APPLIED,
   `reservation-rejected` to FAILED. The UPDATE is guarded by
   `status = 'CONFIRMED'`: an answer that arrives after the order was cancelled
   must not rewrite a document that no longer holds stock. A rejected order
   stays CONFIRMED on purpose — 08-sales.md's retry screen is driven by
   `reservationStatus`, and only its stock is missing.

8. **One queue per consumer/producer pair.** Orders ride on a new
   `inventory.sales` queue (a procurement backlog must not delay a sale), and
   sales keeps ONE consumer on the existing `sales.inventory` queue: inventory's
   item snapshot refresh and its two reservation answers are handled by the same
   class (`InventoryEventsConsumer`, renamed from `ItemChangedConsumer`).
   Two consumers on one queue would silently round-robin the messages between
   them.

## Consequences

- `stock_balances.reserved` is a real invariant, not a cache: it must equal the
  sum of ACTIVE reservations' remaining quantities. M4.6's consumption is the
  one place that lowers both together.
- An order can be confirmed while its stock is short; the FAILED status is the
  signal, and nothing in the order's own lifecycle is corrupted.
- The saga is at-least-once end to end; every step is idempotent, and a lost
  reply only leaves the order PENDING until the retry.
- Releasing is fire-and-forget: no event answers a cancellation. Sales already
  knows the order is cancelled, so there is no status left to move.
