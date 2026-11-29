# ADR-029 — Supplier payments, allocation and the settle currency (M2.9)

Status: accepted (M2.9).

## Context

M2.7 gives procurement the purchase invoice and its supplier ledger; M2.9
records what we pay against it. 06-procurement.md and flow 4 of 13-flows.md
define a payment with two sides (tender and settle), allocation to invoices in
the settle currency only, a `PAYMENT` ledger entry, cached `paidAmount` /
`paymentStatus`, a void with a reversing entry, and both events.

## Decisions

**1. The tender is what moved; the settle side is what it settled.**
`tenderCurrency`/`tenderAmount` is the money handed over and carries `fxRate`
(BASE per tender unit); `baseAmount = round(tender × fxRate)` is the only
number finance needs for cash. `settleCurrency`/`settleAmount` is the debt side
and is the only currency allocations may touch (02-conventions.md §3–4). When
the two currencies are equal the two amounts must be equal; when they differ
the caller must state the settle amount, because only the payer knows what was
agreed. `fxRate` is required for a non-BASE tender and pinned to exactly `1`
for a BASE tender — a rate on the base currency would double-count.

**2. Allocation is FIFO unless the caller names the invoices.**
No `allocations` means oldest due first among the supplier's CONFIRMED
invoices in the settle currency with something outstanding: `dueDate` ascending
with undated invoices last, then `invoiceDate`, then `id` so the order is
stable. Manual allocations are checked one by one — same supplier, CONFIRMED,
same currency, positive, at most the outstanding — and their sum may not
exceed `settleAmount` (the design's rule: allocations never exceed the
payment). What no invoice absorbs is not a fake allocation: it stays
`unallocated` on the snapshot and is a credit with the supplier.

**3. `paidAmount` and `paymentStatus` are recomputed, never incremented.**
Both a payment and a void call one `recomputeInvoice` that sums the invoice's
ACTIVE allocations and derives `PAID`/`PARTIAL`/`UNPAID` from the total. An
increment would drift the moment a void, a retry or a future reconciliation
touches the same invoice; a recompute makes all three agree by construction,
and M2.10's repair job can use the same rule.

**4. One transaction writes the whole payment.**
Payment row (with `SPY-YYYY-NNNNNN` from `document_sequences`), allocations,
the negative `PAYMENT` entry in the settle currency, the invoice caches and
`procurement.supplier-payment.recorded.v1` commit together or not at all. The
ledger row's `idempotencyKey` is `PAY:{paymentId}` and its `fxRate` is the
base-per-settle rate (`|baseAmount| / settleAmount`, 6 decimals), so a
two-currency payment still reports a correct period figure.

**5. Void is the mirror image, and it frees the invoice.**
`void` locks the payment row, writes the positive `PAYMENT_VOID` entry with
`reversalOfId = <PAYMENT entry>`, stamps `voidedAt` on the active allocations,
recomputes every touched invoice and publishes `.voided.v1`. Only then may the
invoice be cancelled — M2.7's `payments_allocated` refusal is the other half of
the same rule and the test asserts both directions. A second void is
`already_voided`, not an error.

**6. The Idempotency-Key lives in the shared table, not in the payment.**
`idempotencyKey` on the message claims `idempotency_keys` (scope
`procurement.payments.create`, SHA-256 of canonical JSON) exactly like the HTTP
interceptor: a repeat with the same body replays the stored response, a repeat
with a different body is `key_conflict`, and a still-running claim is
`request_in_progress`. A refused request releases the key so the client can
correct the body and retry with it. The claim is deliberately outside the
payment transaction — same trade-off as HTTP idempotency, and a crash in
between leaves only a key that expires in 24 hours, never a double payment.

**7. Four queues, same shape as the invoice ones.**
`procurement.payments.create|void|get|list`, parsed in the contracts and
executed by `SupplierPaymentsService`; the runner now serves sixteen queues.
The events' payloads follow 12-events.md exactly (`supplierName`, tender fields,
`fxRate`, `baseAmount`, `method`, `accountId?`, `businessDate`), because finance
consumes them without reading procurement's database.

## Consequences

- A payment never creates a currency it was not told about: settlement,
  allocation and the ledger row all share one currency, and BASE only ever
  appears through the rate.
- The supplier's balance in a currency is the sum of `amount` on its ledger
  rows, so a surplus needs no special row — it is simply the part of the
  negative entry no allocation consumed.
- Reconciliation (M2.10) has one function to repair: `recomputeInvoice`.
- Sales (M4.8) is the same model with the sign flipped and a customer in place
  of a supplier; this service is the template it will follow.
