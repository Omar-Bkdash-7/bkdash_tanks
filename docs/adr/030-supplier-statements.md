# ADR-030 — Statements, aging, opening balances and reconciliation (M2.10)

Status: accepted (M2.10).

## Context

The supplier ledger holds every movement (INVOICE, INVOICE_CANCEL, PAYMENT,
PAYMENT_VOID), but nothing yet turns it into the two screens a buyer needs: a
statement per currency and the aging of what is still open. Go-live also needs
a way to enter the balance a supplier starts with, and the design promises a
job that repairs the cached `paidAmount` (06-procurement.md rule 4).

## Decisions

**1. A statement is a ledger window, not a new table.**
`procurement.suppliers.statement` answers with `openingBalance` (the sum of
`amount` with `businessDate < from`), the ordered `entries` inside
`[from, to]`, and `closingBalance = opening + sum(entries)`. With no window the
opening is 0 and the closing is the supplier's whole balance, which is exactly
the definition in 02-conventions.md: a balance per currency is the sum of
`amount`, never a merged number. Nothing is cached, so the statement can never
disagree with its own entries.

**2. Aging is derived from invoices, not from the ledger.**
`procurement.suppliers.open-invoices` reads CONFIRMED invoices with something
outstanding, computes `outstanding = total - paidAmount` and buckets on
`daysOverdue = asOf - (dueDate ?? invoiceDate)`: `NOT_DUE`, `DUE_1_30`,
`DUE_31_60`, `DUE_61_90`, `DUE_90_PLUS`. It reports per-currency totals and
bucket totals so the screen needs no client-side arithmetic. `asOf` is a
parameter because a report must be reproducible; it defaults to today.

**3. One opening per (supplier, currency), and it may be late only on request.**
`procurement.suppliers.opening-balance` writes one `OPENING_BALANCE` entry with
`sourceType = 'OpeningBalance'`, no `sourceId`, and the idempotency key
`OPENING:{supplierId}:{currency}` — a second attempt is `already_opened`
rather than a second balancing row. If the ledger already moved in that
currency the entry is `entries_exist` unless the caller passes
`allowNonEmpty`, which is the design's "unless permitted": entering a go-live
number after the fact is a deliberate, audited act, and the `note` field is
where the reason goes. A BASE-currency opening is pinned to `fxRate = 1` and a
secondary one must state its rate, because `baseAmount` is reported from it.

**4. Reconciliation repairs the cache from the allocations, and nothing else.**
`ReconciliationService.reconcile` reads every non-DRAFT invoice (optionally one
supplier's), sums its ACTIVE allocations in one `groupBy`, and rewrites only
the rows whose `paidAmount`/`paymentStatus` disagree, returning
`{ invoiceId, docNo, stored…, actual… }` for each repair. The allocations are
the truth; the invoice columns are a cache. Because it recomputes instead of
adjusting, a second run reports zero repairs — the test asserts exactly that,
and the same property makes the job safe to run as often as a deployment
likes.

**5. The job is an interval plus an RPC.**
The runner starts `setInterval` only when `PROCUREMENT_RECONCILE_INTERVAL_MS`
is set (unref'd, cleared on shutdown); the same logic is reachable as
`procurement.suppliers.reconcile` for M6's CronJob and for operators. No
scheduler dependency is added for one periodic query.

**6. Four more queues, the same contract shape.**
`procurement.suppliers.statement|open-invoices|opening-balance|reconcile`, all
parsed in `libs/contracts` and served by `SupplierReportsRpcHandlers`; the
runner now owns twenty queues. Reports are read-only except the opening
balance, which writes one ledger row and no event: an opening balance is not a
document and has no downstream consumer (finance books money, not supplier
debt).

## Consequences

- The statement and the aging report are two views of the same data the
  payments already write; no table or trigger was added.
- `closingBalance` is provably the ledger sum, so a manual calculation in a
  spreadsheet matches the API to the cent — the verification test does that
  comparison per currency.
- Corrections stay append-only: a wrong opening is fixed by a reversing entry,
  not by editing history.
- Sales (M4) reuses the same report shapes with a customer in place of a
  supplier; only the sign convention and the aging source change.
