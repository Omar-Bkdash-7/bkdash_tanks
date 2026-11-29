# ADR-043 — sales orders (M4.4)

Status: accepted (2026-11-18). Scope: `apps/sales` orders, the
`sales.order.requested.v1` / `confirmed.v1` / `cancelled.v1` events, the
notification staff alert. Design: 08-sales.md (`sales_orders`,
`sales_order_lines`), 12-events.md, 11-notification.md.

## Context

M4.4 is the first sales document: it turns a customer and a price list into a
priced order, and it must decide where the price comes from, what an order is
allowed to do next, what the rest of the system learns, and how a customer
reads only their own orders.

## Decisions

1. **The entry status is a property of the source.** A `CUSTOMER_APP` order
   starts `REQUESTED` (the customer asked, staff decide); a `STAFF` order starts
   `DRAFT` (staff build it, then confirm). The entry status is written once, so
   a customer order can never silently skip approval and a staff draft is never
   mistaken for a customer request.

2. **Pricing reads, never guesses.** A line without `unitPrice` is priced from
   the customer's price list — or from the default list when the customer has
   none — by the highest `minQty` the quantity reaches, in the order currency.
   No applicable price is `no_price`, not zero: an order must never be
   confirmable with a price nobody set. An explicit `unitPrice` is the manual
   price of `sales:override-price`; the permission itself is the gateway's
   (M4.11), and the service records the resulting price like any other.

3. **Line arithmetic is rounded once, at full precision.** `unitPrice` is
   dec(18,6) while a whole-unit currency has no minor unit, so multiplying a
   rounded price would turn 2 × 1500.5 SYP into 3002. `computeOrderTotals`
   multiplies quantity × price exactly, rounds the line half-up to the
   document currency, sums the already-rounded lines, then subtracts the
   document discount and adds delivery and tax. A discount larger than its line
   (or than the whole order) refuses the order as `invalid_line`.

4. **One transition table, history on every move.** `DRAFT`/`REQUESTED` →
   `CONFIRMED` (staff), `DRAFT`/`REQUESTED`/`CONFIRMED` → `CANCELLED`,
   `REQUESTED` → `REJECTED`. Each move increments `version`, writes a
   `status_history` row with the actor (and the reason for cancels and
   rejections) in the same transaction, and the creation itself is a
   `null → status` row so the first line of the history is the origin.

5. **Events are facts about effects, published from the outbox.** A customer
   order publishes `sales.order.requested.v1` (it needs staff attention);
   confirmation publishes `sales.order.confirmed.v1` carrying the line ids and
   quantities inventory reserves in M4.5; cancellation publishes
   `sales.order.cancelled.v1` **only from** `CONFIRMED`, because only a
   confirmed order holds stock — cancelling a draft is bookkeeping. Rejection
   has no event: the order never left the building.

6. **`customerId` on a read is a hard scope.** `get` and `list` accept an
   optional customer id and treat a mismatch as `not_found`; the gateway sets
   it from the session for a CUSTOMER caller (M4.11). Filtering only the list
   would leave `GET /v1/orders/:id` open to enumeration, so the scope lives in
   the service.

7. **Staff alerts go to people, not to a list.** `sales.order.requested.v1`
   carries the order number, the customer name, the total and the currency;
   notification resolves the recipients with `auth.users.by-permission`
   (`sales:write`) and records one row per address, deduplicated by
   (source event, template, address). Auth answers with emails only, so the
   alert uses the English template. A missing binding is not fatal for
   notification: no recipients, no email, no error.

8. **`SO` numbers are per-year document sequences.** `formatDocNo('SO', year,
   nextDocNo(tx, 'SO', year))` inside the creation transaction, the same
   mechanism as inventory's adjustments and procurement's invoices.

9. **A missing order date is the factory's calendar day.** `OrderService`
   takes the date from `FACTORY_TIMEZONE` (`businessDate`) when the caller
   sends none. `new Date().toISOString().slice(0, 10)` is the UTC day, and in
   Damascus (UTC+3) that is still yesterday between midnight and 03:00, so an
   order placed at 00:30 would be filed — and numbered — under the previous
   day. The runner refuses to boot without the configured time zone instead of
   falling back to UTC.

## Consequences

- `sales.order.confirmed.v1` has no consumer until inventory reserves stock
  (M4.5); the outbox publish is mandatory, so a deployment without the binding
  correctly reports `NO_ROUTE` instead of losing the event. The cross-service
  test asserts publication against a placeholder binding for that reason.
- The customer's confirmation email is not sent in M4.4: the customer-facing
  document is the invoice (M4.6), and sending two confirmations would be noise.
- Invoiced quantities, partial fulfilment and reservation status transitions
  are M4.5/M4.6; the columns exist and stay at their defaults here.
- Draft editing (changing lines of a DRAFT) is not part of M4.4; a draft is
  confirmed, cancelled, or recreated.
