# ADR-048 — Sales receipts, allocation and the cash sale (M4.8)

Status: accepted (M4.8, docs/tasks/m4.md)
Depends on ADR-045 (invoices and the credit limit), ADR-047 (the invoice
saga). Amends ADR-047 rule 3.

## Context

M4.8 adds the customer's half of the money: a receipt with a tender and a
settle side, allocation to invoices, the cached `paidAmount`/`paymentStatus`,
voiding, the `sales.payment.received` / `voided` events, and the counter sale
of 08-sales.md rule 2 — "an invoice plus a full payment in the same request
with one Idempotency-Key".

Three facts constrain the design.

1. The design's reference scenario is two-currency: an invoice of 1,000
   secondary at `fxRate` 15,000; a first payment of 7,500,000 base settles 500
   secondary; a second payment of 300 secondary leaves 200 and `PARTIAL`. The
   tender and the settled debt are therefore different numbers with different
   rates, exactly as 02-conventions.md §3 describes them.
2. `payment_allocations` is the only link between money and debt, and the
   design makes `paidAmount` a cache "updated in the allocation transaction"
   (rule 8) — so the allocations table is the source of truth and the cache is
   computed, never incremented.
3. The counter sale must record the payment in the same request that writes
   the invoice, but confirmation is asynchronous: the invoice is `CONFIRMING`
   while the receipt is written.

Procurement already solved the same problem for supplier payments (M2.9), so
this task follows it: one transaction per command, allocations locked before
their outstanding is read, a recompute that is the same code path for a
payment and a void, and the ledger as the record of the money.

## Decision

1. **A receipt has two sides and one ledger entry.** The tender carries its own
   currency, amount and `fxRate` (BASE per tender unit, pinned to 1 for a BASE
   tender); `baseAmount = tender × fxRate`, rounded once to base decimals. The
   settle side is the debt: the same amount as the tender when both currencies
   are equal, otherwise an explicit `settleAmount`, because only the caller
   knows the agreement. The `PAYMENT` ledger entry is written in the settle
   currency, NEGATIVE (the customer owes less), with `fxRate = baseAmount /
   settleAmount` at six decimals and `baseAmount` signed the same way. Its
   `idempotencyKey` is `PAY:{paymentId}` and the receipt number is
   `RCT-YYYY-NNNNNN` from the shared sequence.

2. **Allocation is automatic or manual, and the locks come first.**
   - Automatic: every `CONFIRMED` invoice of the customer in the settle
     currency with something outstanding, ordered by `dueDate` ascending with
     undated invoices last, then the invoice date, then the id; each takes
     what it can and the rest moves on.
   - Manual: the named invoices are checked one by one — same customer, same
     currency, status `CONFIRMED` **or `CONFIRMING`**, amount positive and not
     above the invoice's outstanding, and their sum not above the settle
     amount.

   Both paths `SELECT … FOR UPDATE` the candidate invoice rows in ascending id
   order *before* reading their `paidAmount`, so two concurrent receipts cannot
   both fit into the same outstanding amount. The allocation order is decided
   after the lock, over the locked rows.

3. **Manual allocation may name a `CONFIRMING` invoice; automatic may not.**
   Confirmation is what makes the debt: it advances `invoicedQty`, moves the
   order and is counted as exposure by the credit check (ADR-045), so the
   invoice is owed from that moment even though its ledger row arrives with the
   saga's reply (ADR-047). A counter sale must settle exactly such an invoice.
   An automatic sweep stays `CONFIRMED`-only because it is not the cashier's
   decision: it must not pick a debt whose goods inventory may still refuse.

4. **A surplus is a customer credit, not a smaller payment.** What no invoice
   absorbs is reported as `unallocated` on the payment and stays in the ledger
   as the full negative `PAYMENT` amount. Rule 3 lets it be allocated later
   without a new ledger entry, which is why the allocation table — not the
   ledger — is where "which invoice did this money settle" lives.

5. **`paidAmount`/`paymentStatus` are recomputed, under the invoice's lock.**
   `recomputeInvoicePaid` locks the invoice, sums its active allocations and
   writes the cache: zero → `UNPAID`, less than the total → `PARTIAL`,
   otherwise `PAID`. A payment and a void therefore run the same code, and the
   M4.10 reconciliation job will reuse the same rule. The recompute lives in
   `payments/invoice-balance.ts` because the saga's rejection needs it too.

6. **Voiding reverses, never deletes.** The payment row is locked, then: a
   `PAYMENT_VOID` entry with the same fx rate as the original and
   `reversalOfId` pointing at it; every active allocation stamped `voidedAt`;
   each named invoice recomputed; the payment `VOIDED` with `voidedAt`,
   `voidedBy` and the reason; `sales.payment.voided.v1` in the same
   transaction.    `PAYVOID:{paymentId}` is the ledger key, so a second void can
   never write a second entry. The status guard answers `already_voided`; a
   keyed retry with the same body replays the stored success. The key's own
   states are reported as themselves rather than as the payment's: another
   body under the same key is `key_conflict`, and a key still claimed by an
   unfinished request is `request_in_progress` — folding either into
   `already_voided` would tell the caller the payment is voided when it may
   not be.

7. **Both events follow the catalog.** `sales.payment.received.v1` carries
   12-events.md's fields (payment, customer and name, tender currency and
   amount, `fxRate`, `baseAmount`, method, `accountId`, business date);
   `sales.payment.voided.v1` carries the payment id. Their consumers (finance,
   notification) arrive in later milestones, and the outbox retries until a
   queue binds them — the same deliberate choice as ADR-047.

8. **The counter sale is a compound command, not a new document.**
   `sales.cash-sales.create` writes a direct `PICKUP` invoice through
   `InvoiceService`, submits it through the same service and records a payment
   for the invoice total through `CustomerPaymentsService`, all under one
   `Idempotency-Key`. The confirm and the payment use keys derived from it
   (`cash:{key}`, kept inside the column's 100 characters), so a retry can
   never submit twice or pay twice. Three transactions are involved, and that
   is stated rather than hidden: a refusal that wrote nothing releases the key
   (nothing exists); a failure *after* the invoice exists is stored with the
   invoice id, so the retry replays it instead of writing a second invoice.

9. **A rejected invoice releases its allocations (amends ADR-047).** With
   rule 3's manual allocation, a `CONFIRMING` invoice can already be paid. If
   inventory rejects it, `applyRejected` voids the invoice's active
   allocations and recomputes it before moving it to `REJECTED`: the invoice is
   not a debt, the receipt is still money received, so the customer keeps it as
   a credit balance — the `PAYMENT` ledger entry exists and no `INVOICE` entry
   ever will. This is the one addition to the saga M4.8 needs; without it a
   rejected invoice would carry a `paidAmount` that no debt backs.

## Consequences

- The ledger stays authoritative and append-only: a void adds rows, a surplus
  is a negative balance, and no `paidAmount` is ever written by hand.
- Two currencies never mix: allocations, the ledger entry and the invoice are
  all in the settle currency; the base figures are only for reports.
- A receipt can be recorded for a customer with no open invoice; it becomes
  credit and later allocations do not touch the ledger (M4.10 will surface it
  in the statement).
- `sales.payment.received.v1` has no consumer yet, so its outbox rows stay
  pending with a recorded error and retry with backoff. No data is lost.
- The cash sale's invoice is `CONFIRMING` when it is paid, so its `PAID`
  status can be undone by a rejection (decision 9). Cash at the counter is
  therefore "paid, goods pending inventory" until the saga answers.
- Authorization (`sales:write`, and the void's own permission in M4.11) stays
  the gateway's; the service records the actor.
