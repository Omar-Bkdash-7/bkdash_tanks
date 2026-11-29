# ADR-058 — HR pay history: an exclusion constraint in SQL, and an audit trail limited to pay

- Status: Accepted
- Date: 2026-11-21
- Context: M5.1 (`docs/tasks/m5.md`), `docs/design/09-hr.md` `worker_rates`,
  `docs/design/03-common-tables.md` `audit_trail`

## Context

`09-hr.md` gives a worker a pay history: `worker_rates` rows of
`(worker_id, rate, currency, effective_from, effective_to)` where `effective_to`
NULL means "still in force". A worker may have many rows — the pay changed — but
two rows of the same worker may never cover the same day, otherwise "what was
this worker paid on 2026-01-15?" has no single answer and the payroll
calculation would pick one arbitrarily.

Prisma's schema language cannot express an exclusion constraint: it has no
`EXCLUDE USING gist`, and a unique index on `(worker_id, effective_from)` is too
weak — it refuses two periods that start the same day, not two that merely
overlap. Prisma also cannot declare the CHECK constraints the conventions ask
for on amounts and exchange rates.

Separately, `audit_trail` is "for sensitive models only". In HR the sensitive
data is pay: a worker's `payType`, `payCurrency`, and every rate row. A renamed
worker or a corrected phone number is not.

## Decision

1. The overlap rule lives in the database, in a **second, hand-written
   migration** (`20261121120000_rate_periods_no_overlap`) after the generated
   `init`:
   - `CREATE EXTENSION IF NOT EXISTS btree_gist` — a trusted extension since
     PostgreSQL 13, so the service's own role can create it without superuser
     (the migrate Job runs as `bkdash_hr_user`);
   - `EXCLUDE USING gist (worker_id WITH =, daterange(effective_from,
     COALESCE(effective_to, 'infinity'::date), '[]') WITH &&)`.
   The `[]` bound is deliberate: a period ending 2026-01-31 and one starting
   2026-02-01 do not overlap; two periods sharing 2026-01-31 do. An open-ended
   row reaches infinity, so a later period conflicts with it.
2. The same migration adds the CHECK constraints Prisma cannot declare
   (`rate >= 0`, `adjustment amount > 0`, `fx_rate > 0`, `overtime_hours >= 0`).
3. `WorkersService.addRate` **also** pre-checks the overlap with one SQL query,
   so the ordinary attempt answers `{ ok: false, reason: 'duplicate_period' }`
   instead of a constraint violation. The constraint remains the authority: the
   insert's error is translated to the same typed refusal for the race the
   pre-check cannot see.
4. `audit_trail` is written in the same transaction as the change, for
   `Worker` pay fields only: the `CREATE` with `[null, payType]` /
   `[null, payCurrency]`, a `payType`/`payCurrency` change with `[old, new]`,
   and every rate add with `rate`, `rateCurrency` and `rateEffectiveFrom`
   `[previous, new]`, where "previous" is the latest rate that started earlier
   (null for the first).

## Consequences

- The rule holds even for a path that bypasses the service — a manual SQL fix, a
  future bulk import, a second writer — because it is enforced by the table.
- A violation of the typed refusal is still possible in a race, and the service
  maps it; the message contains `worker_rates_no_overlap`, and SQLSTATE `23P01`
  is also recognised, because Prisma does not map exclusions to a stable code.
- `btree_gist` is required in every environment the hr schema reaches. It ships
  with PostgreSQL's contrib package, which the official image includes; the
  extension create is idempotent, so a fresh and an existing database both work.
- Editing a rate row in place is not exposed: correcting pay means adding a
  period, which the trail records. M5.2's attendance and adjustments follow the
  same "sensitive → audit" rule.
