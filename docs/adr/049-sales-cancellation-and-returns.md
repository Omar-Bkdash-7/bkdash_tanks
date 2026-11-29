# ADR-049 — Cancelling an invoice and returning goods (M4.9)

Status: accepted (M4.9, docs/tasks/m4.md)
Depends on ADR-045 (invoices and the credit limit), ADR-046 (the invoice saga),
ADR-047/048 (payments, reversing entries, the four-state Idempotency-Key
contract). Uses the reversal rule of docs/design/05-inventory.md.

## Context

M4.9 closes the two ways a sale can come back:

1. **cancellation** of a confirmed invoice — the whole document was wrong, and
   the goods, if they ever left, return to stock at the cost they left at;
2. **a partial return** — some lines come back, each either restockable or
   scrap, so the customer is credited for what came back and stock only grows by
   the part that is still sellable.

The design constrains the shape:

- 08-sales.md rule 4: *a confirmed invoice cannot be cancelled while active
  allocations or returns exist*; cancelling writes a reversing entry and
  publishes `sales.invoice.cancelled`, so inventory restocks at the original
  cost.
- 08-sales.md rule 5: *a confirmed return writes a `RETURN_CREDIT` entry in the
  invoice currency and restocks only `RESTOCK` lines*.
- 12-events.md fixes both payloads: `invoiceId, lines (lineId, itemId,
  quantity, unitCostBase)` and `returnId, invoiceId, lines (lineId, itemId,
  quantity, condition, unitCostBase), totalBase`.
- 05-inventory.md fixes what a reversal is: *the same type with the opposite
  sign*, the original's cost, `reversalOfId` pointing at it. The stock engine
  enforces it and ignores the caller's type on a reversal.

Two existing behaviours matter. The `INVOICE` ledger entry is the debt
(ADR-046), so the reversal must point at it; and `invoice_lines.returnedQty`
already exists as the per-line progress of returns, so "how much is left to
return" needs no new state.

## Decision

1. **`sales.invoices.cancel` refuses before it writes.** In one transaction:
   lock the invoice row, require `CONFIRMED`, honour `expectedVersion`, refuse
   `payments_allocated` while an active allocation exists, refuse `returns_exist`
   while any non-cancelled return exists. Only then write the reversal, the
   status change, the `status_history` row and the event. Unwinding a payment or
   a return underneath a cancellation would leave one document claiming what
   another has already given back.

2. **The reversal is the `INVOICE` entry's mirror.** One `INVOICE_CANCEL` entry
   for `-total` in the invoice currency (`-totalBase` in base), with
   `reversalOfId` set from the debt's idempotency key
   (`SALES_INVOICE:{id}:INVOICE`), its own key `SALES_INVOICE:{id}:CANCEL`, and
   the **invoice's** business date: the debt and its reversal belong to the same
   period, exactly as procurement's cancellation does (M2.8).

3. **Inventory restocks a cancellation as a reversal, not as a return.** The
   handler finds the invoice's original `SALE` movements and passes only
   `reversalOfId` to the engine: the type (`SALE`), the positive quantity and
   the original unit cost are the ledger's, not the caller's arithmetic. That is
   what "restocks at the original cost" means mechanically, and it keeps
   05-inventory.md's rule that a reversal never invents a type. The
   `SALE_RETURN` type is reserved for real return documents, whose inbound
   movements are new business, not the undoing of an old one.

4. **A return is confirmed in the request that writes it.** There is no draft
   to reconcile: the credit must exist the moment the goods come back, and the
   design's `DRAFT` status stays available for a future two-step screen.
   `sales.returns.create` writes `sales_returns` (`CONFIRMED`), its lines, the
   `RETURN_CREDIT` entry (`-total`, key `SALES_RETURN:{id}:CREDIT`), the
   `returnedQty` increments, the audit row and `sales.return.confirmed`, all in
   one transaction.

5. **`returnedQty` is the return guard.** Each line names an invoice line and a
   quantity no larger than `quantity - returnedQty`, so two returns can never
   give back more than was sold (`exceeds_sold_quantity`). A line twice in one
   request is refused (`duplicate_line`) rather than summed behind the caller's
   back, an unknown line is `unknown_line`, and an invoice that is not
   `CONFIRMED` is `invoice_not_confirmed`.

6. **`RESTOCK` needs a cost, `SCRAP` does not.** The invoice line's
   `unitCostBase` (stored by the saga) travels in the event and prices the
   inbound movement, so the goods re-enter at the value they left at. A return
   with a `RESTOCK` line on an invoice line without a cost is refused
   (`missing_cost`) instead of guessing. `SCRAP` moves nothing, so a scrap-only
   return is `inventoryStatus = NOT_REQUIRED` and inventory is never asked.

7. **The return's amount is `quantity × unitPrice` per line, 2 dp.** The
   invoice line's discount is not re-derived: the customer gets back the price
   they were charged for the unit, and the document-level discount stays on the
   invoice it was granted on.

8. **`inventoryStatus` records how far inventory got, never something else.**
   `PENDING` when the event is written, `APPLIED` or `FAILED` from
   `inventory.movements-applied` / `-rejected` for `SALES_RETURN`. The return
   stays `CONFIRMED` either way: the credit exists because the goods came back,
   and a failed restock is a retry screen, not a reason to pretend the customer
   owes the money again.

9. **A return is readable, with the same scope and filters as an invoice.**
   `sales.returns.get` answers `not_found` for an unknown id **and** for a
   return of another `customerId`, so the answer never confirms that a foreign
   document exists; `sales.returns.list` filters by customer, invoice, status,
   inventory status and a return-date window, newest first (`returnDate`, then
   `returnNo`), with `total`/`limit`/`offset` like every other list. M4.11's
   screen needs to read back the document it just created.

10. **Both commands carry an Idempotency-Key and the four-state answer.**
   `key_conflict`, `request_in_progress`, the stored success replay and the
   business refusal stay distinct (ADR-048 amendment): a caller must never be
   told "already done" when the answer is "your key was reused" or "still
   running".

## Consequences

- A cancelled invoice's receivable is zero, and the inventory ledger shows one
  `SALE` and one positive `SALE` reversal pointing at it.
- A return never changes the invoice's `total` or `paymentStatus`: the debt
  stands and the credit is a ledger balance, which is what makes a later
  payment allocate against the remaining debt naturally.
- The order's `invoicedQty` is not rolled back on cancellation: M4.9 unwinds
  the money and the stock, and re-invoicing a cancelled invoice's order is a
  separate decision (an order that was `INVOICED` stays `INVOICED`).
- `sales.invoice.cancelled` and `sales.return.confirmed` have no consumer yet
  besides inventory (finance and reporting arrive later); the outbox keeps them
  until those queues exist, the same way `sales.payment.*` waits.
