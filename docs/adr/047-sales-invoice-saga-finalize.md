# ADR-047 — Sales finishes the invoice saga and monitors stuck invoices (M4.7.2)

Status: accepted (M4.7.2, docs/tasks/m4.md)
Depends on ADR-045 (invoices and the credit limit), ADR-046 (inventory issues
the invoice).

## Context

M4.6 leaves an invoice in `CONFIRMING` and publishes
`sales.invoice.submitted.v1`; M4.7.1 issues the goods and answers
`inventory.movements-applied.v1` (costs) or `-rejected.v1` (reasons). Flow 1 of
13-flows.md ends in sales: on applied the costs are stored, the invoice becomes
`CONFIRMED`, the customer's `INVOICE` ledger entry is appended and
`sales.invoice.confirmed` is published — one transaction; on rejected the
invoice becomes `REJECTED` with `stockError` and no ledger entry. Step 5 adds a
monitor for invoices that never got an answer.

Two facts constrain the design. Sales already reads `sales.inventory` (one
queue per consumer/producer pair, so the invoice replies must join the
existing consumer), and the confirmation advanced `invoicedQty` and the order's
status (ADR-045 rule 2) before anyone knew whether stock existed — a rejection
has to undo that, or the order would stay `INVOICED` for goods never sold.

## Decision

1. **The replies join the existing inventory consumer.** `InventoryEventsConsumer`
   (queue `sales.inventory`, consumer name `sales-inventory-events`) gains
   `inventory.movements-applied` / `-rejected`, filtered to
   `sourceType = SALES_INVOICE` — a purchase invoice's or a run's costs are
   skipped. The effects live in a new `InvoiceSagaService`, so the consumer
   stays a router and the saga logic is callable from tests and from the
   monitor.

2. **Applied is one transaction that starts from a lock.** The invoice row is
   locked (`FOR UPDATE`) and re-read: the reply is only applied while the
   invoice is still `CONFIRMING`. The same transaction then:
   - writes `unitCostBase` on each invoice line from the reply and
     `cogsBase = sum |valueBase|` (the reply's values are signed, the document's
     cost is positive);
   - moves the invoice to `CONFIRMED` and records the history row;
   - appends the ledger entry — `entryType INVOICE`, the invoice currency,
     `amount = total`, `baseAmount = totalBase`, `businessDate` = the invoice
     date, `idempotencyKey SALES_INVOICE:{invoiceId}:INVOICE` — the debt exists
     only from here;
   - publishes `sales.invoice.confirmed.v1` with the costs.

   A duplicate reply finds `CONFIRMED` and returns; even if two replies raced
   past a read, the ledger's unique key and the event id would refuse the
   second write.

3. **Rejected undoes the invoicing progress.** `CONFIRMING → REJECTED`, the
   reasons written into `stockError` (the same `item requested x, available y`
   text procurement and production show), the invoice's `deliveryStatus`
   cleared to `NOT_REQUIRED` (it will never ship, so it must not sit in the
   delivery queue — ADR-045 rule 10 and ADR-046's consequence), and, for an
   invoice written from an order, `invoicedQty` reduced by its quantities and
   the order put back to the status its remaining progress justifies:
   `CONFIRMED` when nothing is invoiced, `PARTIALLY_INVOICED` when something is,
   `INVOICED` when a line is still fully covered. No ledger entry and no
   `sales.invoice.confirmed` are written: a rejected invoice is not a debt.
   The order row is locked before its lines, the same order the confirmation
   takes them in.

4. **The monitor is an RPC, not a scheduler.** `sales.invoices.monitor`
   (`olderThanMinutes`, default 15; `limit`, default 50) finds invoices in
   `CONFIRMING` whose last attempt is older than the window and republishes
   `sales.invoice.submitted.v1` for each. The payload is built by the same
   `invoiceSubmittedData` helper the confirmation uses, so it is byte-identical
   including `idempotencyKey = INVOICE:{invoiceId}`; only the envelope id is
   new, because `processed_messages` deduplicates by message id. Inventory then
   answers from its movement keys (ADR-046 rule 7) instead of selling twice.
   A CronJob will call the RPC; until then an operator or a test can.

5. **The monitor's history row is the flag and the throttle.**
   "Flagging" an invoice writes a `status_history` row
   `CONFIRMING → CONFIRMING` with a reason naming the republished event. That
   keeps the document's status untouched (it is still waiting), gives the
   support screen a timestamp, and makes the next run measure the window from
   the last republish instead of stampeding the queue every minute. The monitor
   never finalizes anything itself.

6. **The event follows the catalog.** `sales.invoice.confirmed.v1` carries
   exactly 12-events.md's fields — invoice, customer, currency, `fxRate`,
   `total`, `totalBase`, `cogsBase`, `businessDate` — plus the invoice number
   and order id as additive fields. Its consumers (finance, notification)
   arrive in later milestones; publishing it now is deliberate, and the outbox
   keeps retrying until a queue binds it, exactly as it already does for
   `inventory.stock-low` and `auth.user.created` (their consumers are later
   tasks too).

## Consequences

- The ledger entry, the invoice status, the costs and the event are one
  transaction: a `CONFIRMED` invoice without its debt cannot exist, and neither
  can the reverse.
- A rejection restores the order's invoicing state, but the stock hold stays
  `ACTIVE` (M4.7.1 keeps it): the order can be cancelled or re-invoiced, and
  the hold is what makes the retry possible.
- `REJECTED` is final for this document; the retry creates a new invoice from
  the same order (the lines are free again).
- The monitor can republish the same invoice more than once over its life; every
  duplicate is absorbed by inventory's movement keys and sales' status guard.
- Until finance binds `sales.invoice.confirmed.v1`, its outbox rows stay
  pending with a recorded error and retry with backoff. No data is lost.
- The RPC's authorization (`sales:write`, staff-only) is the gateway's job in
  M4.11, like every other sales command.
