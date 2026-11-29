# ADR-050 — Customer statements, aging, exposure and opening balances (M4.10)

Status: accepted (M4.10, docs/tasks/m4.md)
Depends on ADR-045 (invoices), ADR-048 (payments and allocation), ADR-049
(returns). Mirrors ADR-041's supplier reports (M2.10) and flow 5 of
13-flows.md.

## Context

M4.10 is the reading side of the sales ledger, plus the go-live number and the
repair job:

- a **statement per currency**, with a CSV export;
- an **aging report** — 0-30, 31-60, 61-90, over 90 days;
- the **current credit exposure** the credit limit is measured against
  (08-sales.md rule 1);
- an **`OPENING_BALANCE`** entry per (customer, currency) for go-live;
- a **reconciliation job** repairing `paidAmount` and `paymentStatus` from the
  allocations (rule 8).

The design fixes what a balance is: rule 7 — *a customer's balance in a
currency is the sum of `amount` for that currency; two numbers are shown when
two currencies exist*. `customer_ledger_entries` is append-only, so the
statement never needs a stored total. `paidAmount` is a cache of the active
allocations, so the aging report and the job read the allocations rather than
trusting the cache blindly.

Procurement already has the same reports for suppliers (M2.10). The shapes are
deliberately identical: one contract author reading two services should not find
two statement models.

## Decision

1. **A statement is one currency, always.** The message names the currency; two
   currencies are two statements. `openingBalance` is the sum of `amount`
   before `from`, `entries` are the window (ordered by `businessDate`, then
   `occurredAt`, then `id`), and `closingBalance = opening + sum(entries)`. With
   no `from` the opening is zero and the window is the whole history, so the
   identity holds in every case. Entries carry their `sourceType`/`sourceId`/
   `reversalOfId`, because a statement that cannot be traced back to its
   documents cannot be explained to a customer.

2. **CSV is the same document, not a second report.** The message takes
   `format: 'JSON' | 'CSV'` (default `JSON`) and the successful response carries
   `format` and `csv` (`null` in JSON mode). The CSV is
   `businessDate,entryType,sourceType,sourceId,amount,currency,balance`, with a
   **running balance** that starts at the opening, so each line is readable on
   its own; fields are quoted per RFC 4180. Keeping one RPC means the JSON and
   the file can never disagree about which rows belong to the period.

3. **Aging buckets what is still owed, keyed on the due date.** Only `CONFIRMED`
   invoices whose `paymentStatus` is not `PAID`, `outstanding = total −
   paidAmount`, and the day counted from `dueDate` (the invoice date when there
   is none). The buckets are the shared `agingBucketSchema`:
   `NOT_DUE` (0 or fewer days), `DUE_1_30`, `DUE_31_60`, `DUE_61_90`,
   `DUE_90_PLUS`. The response totals `outstanding` per currency **and** per
   bucket; both are needed — one answers "how much do we have to collect", the
   other "how bad is it".

4. **Exposure is today's risk, so it uses one rate.** Balances are read per
   (customer, currency) and converted to base with the message's `fxRate` (BASE
   per secondary unit), not with each invoice's historical rate: the credit
   limit is a limit *now*. A secondary balance with no `fxRate` is refused
   (`missing_fx_rate`) rather than converted at 1, and a rate of zero or less is
   `invalid_fx_rate`. A third currency in the ledger is refused for the same
   reason: dropping it would understate the risk.
   `headroomBase = creditLimitBase − exposureBase`; `null` means no limit,
   and `0` means cash-only, so any balance is over it (`overLimit`). A customer
   with no ledger row still reports a zero exposure when asked by id, because
   the screen needs the headroom.

5. **One opening per (customer, currency), never a fake invoice.** The entry is
   `OPENING_BALANCE` with the deterministic key `OPENING:{customerId}:{currency}`,
   a signed amount (positive = the customer owes us, negative = a credit they
   brought in), `fxRate` pinned to 1 for the base currency, and `baseAmount`
   computed once at base decimals. A second attempt is `already_opened`. If the
   ledger already has entries in that currency the caller must say
   `allowNonEmpty: true`: otherwise the number is a correction, and corrections
   are reversing entries, not a second opening.

6. **The reconciliation job repairs a cache, never money.** It reads every
   non-draft invoice, sums the active allocations once (`groupBy`), and rewrites
   only the rows whose `paidAmount` or `paymentStatus` disagrees, reporting
   `stored` and `actual` for each. Cancelled invoices are included: they must
   have no active allocation, so a drift there is repaired to zero. Running it
   twice reports zero repairs the second time — the job is idempotent and its
   result is the audit trail.

## Consequences

- The reports read only what already exists (`customer_ledger_entries`,
  `invoices`, `payment_allocations`); M4.10 adds no table, no column and no
  migration.
- The statement and the aging report answer different questions from the same
  ledger, and they will disagree on purpose: the statement is history (including
  credits and returns), the aging is open debt by lateness.
- A customer with only a credit balance has a negative exposure and a headroom
  larger than the limit; that is correct, and the UI can show the credit as
  such.
- The exposure report's rate is the caller's responsibility (M4.11 passes the
  rate the screen shows). A stored daily-rate table is a later decision.
