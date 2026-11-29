# ADR-060 — Payroll calculation: a pure calculator, a snapshot, and a recorded advance remainder

- Status: Accepted
- Date: 2026-11-21
- Context: M5.3 (`docs/tasks/m5.md`), `docs/design/09-hr.md` rules 1–3,
  `wage_adjustments`, `payroll_items`

## Context

M5.3 computes a payroll: the DAILY and MONTHLY formulas of rule 1, overtime at
a configured coefficient (rule 3), manual bonuses and deductions, and recovery
of advances. Rule 2 requires the result to be stored as a snapshot so a later
formula change never rewrites history.

Three questions were open in the design:

1. Where do the formulas live, given they must be table-testable and never
   change an old payroll?
2. Rule 3 says "a coefficient from configuration" — which configuration?
3. `wage_adjustments` says an advance the net cannot absorb "stays ACTIVE for
   the following payroll", but the table's columns cannot express a remainder:
   a row is either ACTIVE, APPLIED with a `payrollItemId`, or VOIDED. Applying
   half of a 500 advance to a 450 net and marking it APPLIED would silently
   write off the other 50.

## Decision

1. **A pure calculator** (`calculatePayroll`) takes plain values — pay type,
   rate, fx rate, days in period, attendance counts, manual adjustments and the
   advances already converted into the item's currency — and returns every
   stored amount. It has no database handle, so M5.3's table of cases (daily,
   monthly, absence, overtime, advance larger than the net, secondary currency)
   is a unit test, and the money rules can be read in one file.
2. **Configuration, not a constant:** `PAYROLL_OVERTIME_COEFFICIENT` joins the
   validated environment (default 1.5, bounded 1–10) as
   `payrollOvertimeCoefficient`. The factory's overtime policy changes without a
   code deployment; the value used for a run is frozen in its items.
3. **`wage_adjustments.recovered_amount`** (migration
   `20261121140000_wage_adjustment_recovered_amount`, default 0, CHECK
   `0 ≤ recovered_amount ≤ amount`): `amount` stays what the worker was given,
   the recovered part accumulates, and the remainder is the difference. A
   payroll takes what the net can absorb in business-date order; a row is
   APPLIED only when the remainder reaches zero, otherwise it stays ACTIVE with
   `payrollItemId` naming the item that took the last part.
4. **One transaction, computed before written.** The run reads attendance,
   the rate in force on the period's last day, and ACTIVE adjustments; it
   computes every item first and writes only if no refusal is pending. A
   missing rate (`missing_rate`) or a currency with no supplied rate
   (`missing_fx_rate`) therefore refuses the whole payroll with nothing left
   behind — returning a refusal from inside a `$transaction` callback commits,
   so the order matters.
5. **The period is the guard against double recovery.** Only a DRAFT period can
   be calculated (`not_draft` otherwise), so an advance is never recovered
   twice by re-running a payroll.

## Consequences

- hr owns no exchange rates (finance does, M5.6), so `calculate` receives
  `fxRates` for the currencies the workers are paid in; the base currency is
  implicit. The rate is stored on the item, which is what makes the snapshot
  readable years later.
- An advance in a currency different from the wage is converted through its own
  `fxRate` and the item's, with 2-decimal rounding; the row's remainder is
  adjusted by the same conversion, so the two sides cannot drift by more than
  rounding.
- A worker active but without a rate in force blocks the whole payroll. That is
  deliberate: a payroll missing one worker is worse than one that refuses and
  names the problem.
- The next milestone (M5.4) approves and pays items; because the amounts are
  already frozen, approval only changes status and payment only publishes
  `hr.wage.paid.v1`.
- Recovery is irreversible from hr's side: voiding an advance with
  `recovered_amount > 0` is refused with `partially_recovered` (409 at the
  gateway), because the row stays ACTIVE while part of it already left a
  payslip. Only an advance nothing was recovered from can be voided (ADR-059).
  Settling a partly recovered advance — refunding the withheld part, or
  cancelling a calculated period — is a payroll decision, not a void.
- The two sides exclude each other under a row lock, not by a read-then-check:
  `void` is a single `updateMany` claiming `status = 'ACTIVE' AND
  recovered_amount = 0`, and `calculate` takes `SELECT … FOR UPDATE` on the
  advances it may recover before reading them. Whichever transaction reaches the
  row first wins: a void after a recovery loses the claim and answers
  `partially_recovered`; a recovery after a void no longer sees the row (it is
  not ACTIVE), so a voided advance can never be resurrected by a payroll.
