# ADR-064 — Money-ledger consumers: an event is a fact, and a fact the books cannot take is an alert

- Status: Accepted
- Date: 2026-11-21
- Context: M5.7 (`docs/tasks/m5.md`), `docs/design/10-finance.md` (rule 4),
  `docs/design/12-events.md`, ADR-062 (append-only ledger and `reversalOfId`)

## Context

M5.7 is the first time finance listens instead of being asked. sales,
procurement and hr each publish a payment they have already accepted — the
customer's cash, the supplier's transfer, a wage or an advance — and finance
must put that money on an account without re-deciding anything. Four things
needed an answer: which account, what a redelivery does, what a void does, and
what happens when the currency named has no cashbox.

## Decision

1. **One event, one signed entry.** `sales.payment.received` →
   `+tenderAmount` (`CUSTOMER_PAYMENT`), `procurement.supplier-payment.recorded`
   → `-tenderAmount` (`SUPPLIER_PAYMENT`), `hr.wage.paid` → `-netAmount`
   (`WAGE_PAYMENT`), `hr.advance.paid` → `-amount` (`ADVANCE_PAYMENT`). The sign
   is the direction of the money, so a cash-flow report is a sum, not a case
   statement. `amountBase` is the event's own `baseAmount` where it has one
   (sales, procurement) and `amount × fxRate` where it does not (hr).
2. **The account is a rule, not a lookup the event may override.** Rule 4:
   the event's `accountId` when it names one (and only when that account
   exists and is in the tender currency), otherwise the DEFAULT account of the
   tender currency. Accounts are master data; the consumers never create one.
3. **A book finance cannot write is a poison message, not a retry.** A currency
   with no default account, a named account that does not exist, or one in
   another currency is logged as an alert (`finance.ledger.missing_account`)
   and thrown as `PoisonMessageError`, which the consumer base routes straight
   to the queue's DLQ. The three delay retries would re-read the same unchanged
   master data and only delay the alert. A dependency failure (database down)
   still gets its retries: `PoisonMessageError` is the explicit marker, not a
   blanket "any error".
4. **Two keys, because two different duplicates exist.** `processed_messages`
   makes the same event delivered twice a no-op; the entry's own
   `idempotencyKey` (`ledger:sales:payment:<id>`, `ledger:hr:wage:<id>`, …)
   makes a NEW event id describing an already-booked document a no-op too. A
   unique violation on that key is success (`finance.ledger.already_booked`),
   not a failure.
5. **A void is the mirror of what was booked, found by source.** The void
   events carry only the id, so the consumer reads the original entries by
   `sourceType`/`sourceId` (`SalesPayment`, `SupplierPayment`,
   `WageAdjustment`, `PayrollItem`) and writes one negative mirror per original
   with `reversalOfId`, keyed `ledger:void:<original entry id>`. A void that
   arrives before anything was booked throws a retriable error — the payment
   event is still in flight — instead of quietly doing nothing.
6. **One queue per producer.** `finance.sales`, `finance.procurement` and
   `finance.hr` (12-events' `<consumer>.<producer>` rule), each with its own
   channel, DLQ and prefetch: a backlog of supplier payments cannot delay
   wages. `finance.sales` and `finance.procurement` also carry the void events;
   `finance.hr` carries `hr.advance.*` and `hr.wage.paid.*`. An event outside
   the bound patterns is logged and acked, not looped on.

## Consequences

- The books never wait for an operator to create the missing cashbox: the
  event sits in the DLQ, visible with `x-error-reason`, while the rest of the
  currency's queue keeps moving.
- Replaying a DLQ event after the account is created books it exactly once.
- `hr.advance.voided.v1` is handled even though M5.7's build list names only
  the paid events: without it a voided advance would stay in the books forever.
- M5.8 reads these entries (`sales.collected`, `purchases.paid`, `wages.paid`)
  from the same rows; no projection logic leaks into the booking path.
