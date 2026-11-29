# ADR-028 — Purchase consumer and the inventory ↔ procurement loop (M2.8)

Status: accepted (M2.8).

## Context

M2.7 confirms a purchase invoice without waiting for inventory (flow 2 of
13-flows.md). M2.8 closes the loop: inventory consumes the confirmation,
writes `PURCHASE` movements through the stock engine and answers
`inventory.movements-applied` or `rejected`; procurement consumes that answer
and moves `inventoryStatus` to APPLIED or FAILED, with an RPC to retry a
FAILED invoice.

## Decisions

**1. Two durable queues, one per direction, named by the shared topology.**
`inventory.procurement` is bound to `procurement.purchase-invoice.confirmed.v1`
and `.cancelled.v1`; `procurement.inventory` is bound to
`inventory.movements-applied.v1` and `inventory.movements-rejected.v1`
(12-events.md). Both runners assert the exchange and the queues on boot
(`setupTopology`, idempotent), and each service's outbox worker publishes on a
CONFIRM channel. No service calls another synchronously on this path.

**2. Exactly-once processing is a row, not a hope.**
Both consumers extend `IdempotentConsumer`: one interactive transaction inserts
`processed_messages(consumer, message_id)` with `ON CONFLICT DO NOTHING` FIRST,
then applies the effect and writes the reply event in that same transaction.
A redelivery finds the row and acks without touching the ledger; a failed
effect rolls the dedupe row back and the retry applies cleanly. The engine's
`idempotencyKey` (`PURCHASE_INVOICE:{invoiceId}:{lineId}:1`, `:REV` for the
reversal) is the second line of defence when a retry arrives as a NEW event id
— the retry RPC republishes, and inventory's keys make that a no-op.

**3. A rejection is an answer, not an error.**
`InsufficientStockError` is caught inside the consumer's transaction, written
as `inventory.movements-rejected.v1` with the engine's own
`{ itemId, requested, available }` reasons, and the message is acked. Retrying
would produce the identical refusal and burn the delay queues. Every other
failure (a dead database, a broker hiccup) is rethrown and rides the
5 s/30 s/5 min backoff → DLQ machinery of `EventConsumer`.

**4. `movements-applied` reports only what moved.**
The event carries `lineId` (the document line, not the movement), `itemId`,
`quantity`, `unitCostBase`, `valueBase` and `totalValueBase`. It is published
only when at least one movement was actually inserted: a retry that found all
keys present changes nothing and says nothing. The `lineId` comes from the
confirmation's own lines, so the caller can match its document without
re-reading inventory.

**5. Cancellation reverses what the ledger holds, not what the event says.**
On `.cancelled.v1`, inventory selects the invoice's non-reversed `PURCHASE`
movements by `(sourceType, sourceId)` and passes each id as `reversalOfId`; the
engine derives the negation and the original cost. The reversal's
`businessDate` is the day it happens — the correction belongs to the period in
which it is made. If nothing was applied (the confirmation had been rejected)
there is nothing to reverse and no event is published.

**6. APPLIED requires CONFIRMED; FAILED does not.**
Procurement's reply consumer sets APPLIED only on a CONFIRMED invoice, so a
late acknowledgement cannot resurrect a document the user cancelled. FAILED is
recorded whatever the status, because a cancelled invoice whose reversal
inventory refused is precisely the inconsistency the retry screen exists for.
Consequently the retry RPC chooses its event by status: a CONFIRMED invoice
republishes the confirmation, a CANCELLED one republishes the cancellation.
The retry is refused unless `inventoryStatus = FAILED`, and it flips the
document back to PENDING before publishing so the screen reflects that
something is in flight.

**7. The cross-service test wires the real classes.**
`apps/inventory/test/purchase-integration.int-spec.ts` starts two Postgres
containers and RabbitMQ, migrates both schemas, and builds the production
wiring by hand: each service's `OutboxWorker` on a CONFIRM channel, plus the
real `PurchaseInvoiceConsumer` and `InventoryMovementsConsumer`. The restart
case stops inventory's consumer tag only — procurement keeps confirming, the
event waits in the durable queue, and starting the consumer again completes
the backlog. That is the operational guarantee, tested rather than asserted.

## Consequences

- `inventoryStatus` is a truthful mirror of stock: PENDING means "in flight",
  APPLIED means "the balance moved", FAILED means "inventory refused, look
  here". No screen has to infer it from the ledger.
- The retry path is safe by construction: the same invoice can be republished
  any number of times without a double movement.
- A purchase invoice's failure can only come from its cancellation reversal
  (a purchase always increases stock), which is why FAILED must survive
  CANCELLED.
- M2.9's payments reuse the same consumer base and outbox; nothing here is
  purchase-specific except the document ids and the queue names.
