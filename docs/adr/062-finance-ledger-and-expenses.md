# ADR-062 — Finance: a computed balance, an append-only ledger and an expense that must match its account's currency

- Status: Accepted
- Date: 2026-11-21
- Context: M5.5 (`docs/tasks/m5.md`), `docs/design/10-finance.md`,
  `docs/design/02-conventions.md` (append-only ledgers)

## Context

finance is the first service whose single job is money that other services
report. M5.5 only needs accounts, categories and side expenses; the ledger it
writes is the table M5.7 fills from payment events and M5.9.1 reads for the
reports. Three questions had to be answered before writing it.

## Decision

1. **The balance is computed, never stored.** `balance = openingBalance + sum(ledger_entries.amount)` (10-finance.md rule 1). One fact, one place: an expense writes its entry, a void writes the mirror entry, and the balance follows. There is no second path that could drift, and no repair job.
2. **Voiding is a mirror entry, not an edit.** The ledger is append-only (02-conventions.md). `void` claims the expense with a conditional update (`status = 'CONFIRMED'`) and writes an entry with the opposite sign carrying `reversalOfId`; a second void loses the claim and answers `already_voided` without booking money twice. The `idempotencyKey` is derived from the fact (`expense:<id>`, `expense-void:<id>`), so even a retried write cannot double-post.
3. **An expense must be in its account's currency.** The message carries `currency` and the service refuses a mismatch (`currency_mismatch`) instead of converting: a ledger entry is signed in its account's currency, and silently re-denominating it would make the balance meaningless. The base amount (`amount * fxRate`) is stored beside it for the reports.
4. **One default account per currency is a database rule.** The partial unique index `financial_accounts_one_default_per_currency` lives in the migration (Prisma cannot declare it); `accounts.update` clears the previous default in the same transaction, so an operator chooses a default rather than colliding with it.
5. **Categories are master data.** Retired with `isActive = false`, never deleted, because their `code` is the `expenses.total` dimension of the M5.8 projection.
6. **Creation is one insert, and the unique index is the claim.** `accounts.create` and `categories.create` do not read-then-insert: the insert is the check, and a `P2002` is mapped to a refusal. Two requests with the same code therefore race on the constraint — one wins, the other gets the refusal — instead of both passing a read and one surfacing a raw 500. An account has TWO unique rules, so the violation is classified by the index the database named: `code` → `duplicate_code`, the partial default index → `duplicate_default` (the code is free; the currency already has its default, and choosing one is `accounts.update`). Reporting the second as `duplicate_code` would send an operator looking for a code that is not duplicated.
7. **The seed is idempotent and business-neutral.** Seven categories and one zero-balance cashbox per configured currency (base and secondary), inserted with `ON CONFLICT (code) DO NOTHING`. An opening balance is a business fact an operator enters, so the seed never invents one.

## Consequences

- A report can rebuild every balance from `legacy_entries` alone; there is no stored number to reconcile.
- A voided expense stays in `expenses` with `status = 'VOIDED'` and two ledger rows, which is exactly what an auditor needs.
- The CHECK constraints (`amount > 0` on expenses, `amount <> 0` on entries, positive transfer amounts between two different accounts, positive rates) make the design's sign rules structural.
- M5.6 adds rates and transfers on the same tables; M5.7's consumers write `CUSTOMER_PAYMENT`/`SUPPLIER_PAYMENT`/`WAGE_PAYMENT`/`ADVANCE_PAYMENT` entries through the same `idempotencyKey` discipline.
- The two default cashboxes are seeded in the base and secondary currency; a third currency needs an account created by an operator before any payment in it books (10-finance.md rule 4 sends the event to the DLQ instead of creating one).
