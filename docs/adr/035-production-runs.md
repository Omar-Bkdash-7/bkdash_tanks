# ADR-035 — Production runs (M3.3)

Status: accepted (M3.3).

## Context

M3.2 gave production versioned recipes. M3.3 is the run: the document that
consumes materials and yields products, with the lifecycle PLANNED →
IN_PROGRESS → COMPLETED (or CANCELLED), the planned and actual quantities the
waste report compares, and the event inventory applies (07-production.md,
flow 3 of 13-flows.md). M3.4 prices it, M3.5 adds replies and reversal, M3.7
the reports.

## Decisions

**1. Nothing derived is accepted from the caller.**
A run's outputs name a recipe version and the good/rejected quantities; the
service reads the recipe and computes everything else: every material's
`plannedQty` (rule 2's prefill) and every output's `allocationWeight`
(rule 1: `(good + reject) x Σ quantityPerUnit`). If the caller could send a
weight, the cost split would be a number someone typed, and two runs of the
same recipe would cost differently for no reason.

**2. The plan is arithmetic, so it lives in pure functions.**
`apps/production/src/runs/quantities.ts` holds `plannedMaterialQuantity`,
`allocationWeight` and `quantityPerUnitSum` over `Decimal`, with no database,
no service and no I/O. The M3.3 verify item — planned quantities and weights
of a run with two products — is a unit test with hand-computed numbers
(weights 132 and 35, steel 131, paint 37). Decimal, not number: a planned
quantity is dec(18,3) and a double cannot represent 0.1.

**3. Waste is planned into consumption, never into the weight.**
`plannedQty = quantityPerUnit x (good + reject) x (1 + waste/100)`: the
expected loss is consumption the run is allowed to take, which is why the
waste report compares actual against *this* number rather than against the
bare recipe. The weight uses the quantities without waste because it splits
cost among what the run actually produced.

**4. A run only plans from an ACTIVE recipe, and resolves the product.**
A DRAFT recipe is not a decision; an ARCHIVED one belongs to a past version.
The service refuses `recipe_not_active` and reports the ids. The finished
product's `unitCode` comes from `inventory.items.resolve` (the recipe holds
material units, not the product's), so a run of a product that no longer
exists is `unknown_item` rather than a row with a guessed unit.

**5. Completion is one transaction: status, history, event.**
Completing flips `status = COMPLETED`, sets `inventoryStatus = PENDING`,
records `status_history`, and writes `production.run.completed.v1` into the
outbox — all inside one transaction, with the row locked (`SELECT ... FOR
UPDATE`) and the version checked. The event carries the numbers inventory
needs and cannot re-derive: each material's `actualQty`, each output's
`goodQty`, `rejectQty` and `allocationWeight`, plus `extraCostBase = 0`.
Two integration tests carry the weight of that claim: the event and the
status appear together, and a failing outbox write rolls the completion back
completely (status still PLANNED, no COMPLETED history row, no event row).

**6. A completed run is not editable — the state machine, not a flag.**
`update` accepts PLANNED and IN_PROGRESS only; anything else is
`not_editable` (a stale `expectedVersion` is `version_conflict`). A late edit
would make the run disagree with the event
inventory already applied, and the design's answer to a wrong completed run
is M3.5's reversal (a second, reversing document), not a rewrite.

**7. Status history records the document's life, including its birth.**
`PLANNED` is written with `fromStatus = null` at creation, then every
transition (start, complete, cancel) adds a row. That is what the M3.7
reports and the audit screen read; without the birth row, a cancelled-before-
start run has no history at all.

**8. The runner publishes; it does not yet consume.**
The runner now opens a CONFIRM channel, asserts the events exchange
(`setupTopology` with no bindings) and runs an `OutboxWorker` alongside the
RPC server and client. Production has no consumer until M3.5
(`inventory.movements-applied` / `-rejected`).

## Consequences

- M3.4 reads `actualQty`, `allocationWeight` and `extraCostBase` from the
  event; it never needs to call production back.
- M3.5's reversal starts from COMPLETED and moves to REVERSED with a
  reversing event; the lock and the version check are already there.
- The waste report (M3.7) is `plannedQty` against `actualQty` per material —
  two columns on the same row, not two documents.
- A cancelled run publishes nothing: it never consumed or produced anything
  inventory could apply.
