# ADR-037 — Run replies, re-send and reversal (M3.5)

Status: accepted (M3.5).

## Context

M3.3 publishes the completion; M3.4 turns it into stock and answers with
`movements-applied` or `movements-rejected`. M3.5 closes the loop on
production's side: the run must show whether the stock moved and what it
cost, a rejected run must be retryable once the cause is fixed, and a
completed run must be reversible without rewriting its history
(07-production.md rules 3 and 4, 05-inventory.md).

## Decisions

**1. Costs come back from inventory, never recomputed.**
`inventory.movements-applied.v1` carries the `unitCostBase`/`valueBase` the
ledger actually used. The consumer writes them onto each material, each
output, and totals them into the run's `materialCostBase` (the abs of the
consumption lines) and `totalCostBase` (the output lines). Recomputing from
the recipe would drift from the averages that priced the movements; the
document would then disagree with the ledger it created.

**2. The sign of a line separates the two halves.**
A run may consume and produce the same item (rework). The reply's lines are
matched to materials by a negative `quantity` and to outputs by a positive
one — not by membership in the run alone — so both halves are stored where
they belong.

**3. A reply for a REVERSED run refreshes the status only.**
Reversing produces a second, negative set of movements. Storing those values
would turn the run's cost into a negative or a zero and erase what the
completion cost. The reply therefore sets `inventoryStatus = APPLIED` and
leaves every cost column as the completion wrote it.

**4. Re-send is the same run under a new event id.**
`production.runs.resend` requires COMPLETED + `FAILED` or `PENDING`, clears
the error, sets PENDING and republishes the completion payload. The event id is
new (so the consumer's `processed_messages` does not drop it), but the
movement keys are not: `PRODUCTION_RUN:{runId}:{itemId}:{seq}`. Inventory's
engine therefore skips whatever it already applied and writes only what is
missing — a retry after a partial attempt completes it instead of doubling
it. An APPLIED or NOT_REQUIRED run is refused (`not_resendable`): there is
nothing to re-send.

**5. Reversal requires something to reverse.**
`production.runs.reverse` accepts a COMPLETED run whose `inventoryStatus` is
APPLIED, moves it to REVERSED, records the history row and publishes
`production.run.reversed.v1`. A FAILED run has no stock to take back, so it is
`not_reversible` — its path is the re-send. The run's costs and quantities are
never edited: the reversal is a second set of movements, exactly the
append-only rule of 05-inventory.md.

**6. Inventory reverses originals one by one, with their own keys.**
The consumer selects the run's movements with `reversal_of_id IS NULL` and
asks the engine for a reversal of each; the engine copies item, type, sign and
cost from the original and writes `reversalOfId`. The reversal's key uses the
ORIGINAL's id as `sourceLineId`, otherwise every reversal of one run would
share `PRODUCTION_RUN:{runId}:-:{seq}:REV` and the unique key would silently
drop all but the first.

**7. A refused reversal is a business answer.**
If the produced stock was already sold, taking it back would go negative on an
item that forbids it; the savepoint rolls the whole reversal back and
`inventory.movements-rejected.v1` is published. Production stays REVERSED and
the retry screen shows the failure — the two sides are reconciled by fixing
the stock and re-sending, never by a silent half-reversal.

**8. One queue pair per direction, one runner.**
Production binds `production.inventory` (consumer) alongside its RPC server and
outbox worker; inventory's `inventory.production` binding gains the reversal
pattern. Both consumers are `IdempotentConsumer`s, so a redelivery is free and
a failed effect retries cleanly.

## Consequences

- `production_runs` now carries the real cost of the run; the M3.7 reports read
  it without calling inventory.
- The retry screen has one RPC (`resend`) and one reason
  (`not_resendable`); the reversal has one RPC and one reason
  (`not_reversible`).
- History is complete: PLANNED → COMPLETED → REVERSED, plus the failure and
  retry visible through `inventoryError` and the events.
- M3.6 (fuel) reuses the same reply consumer pattern for `FUEL_USAGE`.
