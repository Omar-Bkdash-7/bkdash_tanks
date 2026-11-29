# ADR-061 — Payroll: approval freezes the snapshot, payment is per item, and the permissions are split

- Status: Accepted
- Date: 2026-11-21
- Context: M5.4 (`docs/tasks/m5.md`), `docs/design/09-hr.md`
  (`payroll_periods`, `payroll_items`, rule 4), `docs/design/12-events.md`
  (`hr.wage.paid.v1`), `libs/common/src/permissions.ts`

## Context

M5.3 produces a calculated period: a snapshot of what every worker is owed. M5.4
turns that snapshot into money: an approval, then one payment per item, with an
event per payment for finance.

Three questions were open:

1. What does approval actually change, given there is no item-edit command?
2. How is "an item paid twice publishes one event" enforced — the outbox is
   at-least-once, so the answer cannot be "the code path runs once"?
3. Who may do it? `permissions.ts` already distinguishes `hr:write`,
   `payroll:approve` and `payroll:pay`.

## Decision

1. **Approval is the freeze.** `hr.payroll.periods.approve` moves CALCULATED →
   APPROVED, sets `confirmedAt/By` and increments `<doc>.version`. Since only a
   DRAFT period can be calculated (M5.3), an approved period can never be
   recalculated: the amounts paid are exactly the amounts approved. hr exposes
   no item-update command at all, so "an approved period refuses item edits" is
   structural rather than a check — there is nothing to call.
2. **Payment is claimed, not checked.** `hr.payroll.items.pay` updates the item
   with `where { id, status: 'PENDING' }`; a zero row count is `already_paid`.
   Only the transaction that wins that update writes the `hr.wage.paid.v1`
   outbox row, in the same transaction as the item's paid fields. Two concurrent
   payments, or a retried request, therefore produce one payment and one event —
   the database decides, not a read-then-write window.
3. **The period closes itself.** After the update the service counts the
   period's PENDING items; zero means every wage is paid, so the period becomes
   PAID with `paidAt/By`. Partial payment leaves it APPROVED.
4. **Cancelling is for unpaid periods.** A period with any PAID item is refused
   (`already_paid`): the money already left, and reversing a payment belongs to
   finance, not to a payroll edit. A cancelled period keeps who/when/why.
5. **The permissions are split in the gateway.** Reading is `hr:read`,
   preparing/recording is `hr:write`, approving and cancelling a period are
   `payroll:approve`, paying an item is `payroll:pay`. The person who prepares a
   payroll is not, by default, the person who releases the money; the service
   trusts the gateway for this (as every other service does).

## Consequences

- `businessDate` on the payment travels in the event, not on the item: the
  ledger cares which day the money moved, and wages can be paid late.
- The event carries the item's snapshot amounts (`netAmount`, `currency`,
  `fxRate`), never a recomputation, so a later formula change cannot alter what
  finance booked.
- The gateway needed one test seam: `AppModule.forRoot({ domainTransport })`.
  It is only used by the hr route e2e, which exercises the real guards and
  refusals without a broker; production passes nothing and the RabbitMQ client
  is used.
- Cancelling leaves the calculated items in place as a record of what was
  computed but not paid — the status is the authority, not the absence of rows.
