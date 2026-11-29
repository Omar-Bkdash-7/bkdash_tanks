# ADR-059 — Attendance is create-only per day, and an advance carries its event

- Status: Accepted
- Date: 2026-11-21
- Context: M5.2 (`docs/tasks/m5.md`), `docs/design/09-hr.md`
  (`attendance_records`, `wage_adjustments`), `docs/design/13-flows.md`

## Context

M5.2 records the daily facts a payroll is computed from: who was present, who
was absent, who took leave, and how many overtime hours. It also records money
that moves outside the payroll — an advance is paid the moment it is recorded —
and money the payroll will apply later (a deduction, a bonus, an overtime
payment).

Two questions had to be answered before writing code:

1. Is an attendance row editable after it is recorded? The design gives the
   table `recordedBy` and an `<audit>` block but names no correction path, and
   M5.2's verify item is "a duplicate attendance record is refused".
2. An advance is money out of the cashbox *now*, but the row lives in hr while
   the cashbox lives in finance. How does finance learn about it, and what
   happens if that knowledge is lost?

## Decision

1. **Attendance is create-only.** `hr.attendance.record` and
   `hr.attendance.bulk` insert; the unique `(worker_id, work_date)` index is the
   rule and a collision answers `duplicate_record`. There is no update or delete
   path in M5.2: a recorded day is a fact, and correcting one is a deliberate
   operation whose shape (who may correct, what stays in `status_history`) the
   design has not fixed yet. When it is needed it becomes its own RPC with its
   own audit row, not a silent overwrite.
2. **Bulk is all-or-nothing.** The supervisor's sheet for one day is written in
   a single transaction: one unknown worker or one already-recorded row refuses
   the whole day, so a day is never half-recorded and an operator never has to
   guess which rows landed.
3. **An advance's event commits with the row.** `hr.adjustments.create` for
   `ADVANCE` writes the `wage_adjustments` row, its `audit_trail` entry and the
   `hr.advance.paid.v1` outbox row inside one transaction; the outbox worker
   publishes it later on a confirm channel. Finance either eventually sees the
   money or the advance never existed — no window where a paid advance has no
   event. Deductions, bonuses and overtime pay publish nothing; they are amounts
   the payroll applies (M5.3).
4. **Voiding follows the design's status rules.** `ACTIVE → VOIDED` records
   who/when/why and is audited. `APPLIED` may not be voided
   (`already_applied`): the payroll item is the snapshot of what was paid, and
   changing it is a payroll decision. A second void answers `already_voided`.

## Consequences

- A correction feature has to be added deliberately later; until then, the wrong
  day can only be recorded once, which is visible and safe rather than silent.
- `hr` now needs its events side (a confirm channel and the outbox worker) even
  though it consumes nothing yet; the runner asserts the exchange with no
  bindings, and M5.3/M5.4's payroll events reuse the same worker.
- A voided advance stays recorded as money that went out.

  **Resolved after M5.2** (the gap this ADR first flagged): `hr.advance.voided.v1`
  now exists, and voiding settles the paid event by state — the pending
  `hr.advance.paid.v1` outbox row is deleted when it has not been published yet
  (`published_at IS NULL` under the publisher's own row lock, so the two paths
  cannot both happen), and the reversal is published when it already has. An
  advance voided before finance heard about it leaves no event at all; one
  voided afterwards leaves the pair. M5.7 consumes both.
