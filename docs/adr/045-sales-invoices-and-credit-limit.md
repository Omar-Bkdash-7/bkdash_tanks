# ADR-045 — Sales invoices and the credit limit (M4.6)

Status: accepted (M4.6, docs/tasks/m4.md)
Supersedes: nothing. Depends on ADR-043 (orders), ADR-044 (reservations).

## Context

The invoice is the document that turns a promise into a debt: it copies what
was sold, freezes the price and the customer's name on the paper, and — from
M4.7 on — consumes the stock reservation and writes the customer ledger entry.
It is also the only place a credit limit can be enforced honestly, because it
is the last moment before the debt exists.

M4.6 stops at the start of the saga: confirmation moves the invoice to
`CONFIRMING` and publishes `sales.invoice.submitted.v1`. Inventory's handler
(M4.7.1) and the finalize/reject step (M4.7.2) are separate tasks.

The verification asked for three hard cases: the limit refusing without the
permission and passing with it, a repeated confirmation with the same key
creating no second event, and an invoice from an order moving `invoicedQty`.

## Decision

1. **One invoice, two entry points.** A **direct** invoice carries
   `customerId` + `lines` and prices them exactly like an order (the same
   `priceDocumentLines` helper: price list by quantity tier, manual price for
   `sales:override-price`, snapshot of SKU/name/unit). An invoice **from an
   order** carries `orderId` and copies the order's remaining
   (`quantity − invoicedQty`) lines with their prices, discounts and
   snapshots. Supplying both `orderId` and `lines` is `lines_not_allowed`:
   otherwise a caller could invoice quantities the order never sold.

2. **`invoicedQty` moves only at confirmation.** A draft invoices nothing, so
   a cancelled or forgotten draft never blocks the order. Confirmation locks
   the order row and its lines (`FOR UPDATE`, ascending id) and adds each
   line's quantity only if the remainder covers it; a second draft built
   before the first confirmation is therefore answered `over_invoiced` and
   stays `DRAFT`. A fully invoiced order becomes `INVOICED`, a partially one
   `PARTIALLY_INVOICED`, each with a `status_history` row.

3. **The customer snapshot is the record — except for a walk-in.** A
   `WALK_IN` customer is anonymous: the name and phone typed on the sale are
   printed on this invoice and never written back to the shared record. Every
   other invoice snapshots the stored customer, so correcting the record
   corrects future invoices only.

4. **The credit check measures the ledger plus the invoices in flight,
   converted at this invoice's rate.** At confirmation, with `creditLimitBase`
   not null, the service sums the customer's `customer_ledger_entries` per
   currency — the ledger is authoritative, `paidAmount` is a cache (rule 8) —
   converts the secondary balance with the **invoice's** `fxRate`, adds the
   `totalBase` of every invoice of that customer still in `CONFIRMING`, adds
   this invoice's `totalBase`, and refuses `credit_limit_exceeded` (with the
   exposure, the limit and the invoice's base amount) when the sum exceeds the
   limit. Equality passes (`<=`). A balance in a third currency is
   `unsupported_currency` rather than silently dropped from the exposure. The
   customer row is locked for the check, so M4.7.2's ledger write and a
   concurrent confirmation cannot both pass on the same headroom.

   Counting `CONFIRMING` is what makes that lock sufficient. A confirmed
   invoice is a debt from the moment it leaves `DRAFT`, but its ledger row is
   only written when the saga finishes (M4.7.2). Ledger-only exposure would
   read the same headroom for two confirmations of the same customer and let
   both through — the limit would be breached by the sum of two invoices, not
   one. `totalBase` is already in base currency at each invoice's own rate, so
   the in-flight sum needs no conversion; the invoice being confirmed is
   `DRAFT` at that point and is excluded by id to keep the sum unambiguous.
   Once the saga moves an invoice to `CONFIRMED` its ledger row replaces its
   in-flight amount, so it is never counted twice.

5. **A walk-in is cash, not credit.** The seeded `WALKIN` row has
   `creditLimitBase = 0`, which 08-sales.md defines as "cash only". Read
   literally, every walk-in invoice would need `sales:override-credit` to be
   confirmed, although the money is taken at the counter. The check therefore
   exempts `WALK_IN` customers; M4.8's cash-sale path will additionally
   subtract the payment taken in the same request.

6. **`sales:override-credit` is a gateway decision carried as a flag.** The
   service has no users table and no permissions; like `sales:override-price`,
   the gateway checks the claim and sends `overrideCredit: true`, and the
   service records the actor. Without the flag the refusal carries the numbers
   the UI needs to explain it.

7. **Confirmation is idempotent by key, and the key is checked first.** The
   `Idempotency-Key` is required and claimed in the shared `idempotency_keys`
   table (scope `sales.invoices.confirm`, 24 h). A replay with the same key
   and the same request hash returns the stored response — the status check is
   never reached, so no second `sales.invoice.submitted.v1` is written. The
   same key with a different invoice (different hash) is `key_conflict`; a
   different key on an already submitted invoice is `not_draft`. A refused
   confirmation releases the key so the caller may correct and retry, the
   supplier-payment convention.

8. **The outgoing event is a deterministic key plus what inventory needs.**
   `sales.invoice.submitted.v1` carries the invoice, its order (nullable), the
   lines with `orderLineId` (so inventory consumes the reservation it made in
   M4.5 instead of reserving again), the business date (the invoice date), and
   `idempotencyKey = INVOICE:{invoiceId}` — deterministic, so a monitor
   republish in M4.7.2 reuses it and inventory applies the movements once.

9. **`DRAFT → CONFIRMING` writes the history and the event in one
   transaction**, guarded by a `FOR UPDATE` read of the invoice: two
   conflicting confirmations serialize on the row, the loser sees
   `CONFIRMING` and answers `not_draft`. `expectedVersion` is the optional
   optimistic check the UI may send.

10. **A delivery invoice starts `PENDING`, and only the invoice carries a
    delivery status.** `DeliveryStatus` is `NOT_REQUIRED, PENDING, DELIVERED`
    (08-sales.md); an invoice written from an order with
    `deliveryMethod = DELIVERY` — or a direct invoice that asks for delivery —
    is set to `PENDING` at creation, with `deliveredAt` null, so the delivery
    screen has a queue from the start. A pickup invoice is `NOT_REQUIRED` and
    never waits on a delivery.

    `sales_orders` deliberately has **no** `delivery_status` column: the design
    table lists only `deliveryMethod`, `deliveryAddress`, the contact fields and
    `requestedDeliveryDate`, and the schema and migration follow it. An order
    is a promise with delivery *attributes*; the invoice is the document that
    ships, so delivery tracking begins when it exists (with its own address and
    fee snapshot) and its status advances independently of the order's
    invoicing status. Adding a second status column to the order would leave
    two places to keep in step with no reader, so the decision is to keep the
    single invoice column and leave orders as they are.

## Consequences

- An invoice in `CONFIRMING` has no ledger entry and no cost yet: it is not a
  debt until M4.7.2 applies inventory's answer, which is why the credit check
  adds `totalBase` itself instead of looking for the invoice in the ledger.
- A rejected submission (M4.7.2) must roll `invoicedQty` back; the column is
  advanced here once, under the order-line lock, so the reversal is a single
  subtraction there.
- The document-level amounts of an order (delivery, discount, tax) are copied
  once: delivery on the first invoice, discount and tax only when the invoice
  covers the whole order. A line discount is prorated when only part of the
  line is invoiced.
- Credit exposure is a per-customer serialization point, so two confirmations
  for the same customer never oversell the limit together: the loser of the
  lock sees the winner's `CONFIRMING` invoice in its exposure.
- `deliveryStatus` is set once at creation and is not part of the saga: a
  rejected submission leaves the pending delivery of a document that will
  never ship, and M4.7.2 must clear it when it rejects the invoice.
