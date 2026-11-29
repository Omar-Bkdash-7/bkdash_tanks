# ADR-036 — Production consumption and costing in inventory (M3.4)

Status: accepted (M3.4).

## Context

M3.3 publishes `production.run.completed.v1` with each material's
`actualQty`, each output's `goodQty`/`rejectQty`/`allocationWeight`, and
`extraCostBase = 0`. M3.4 is inventory's side of flow 3: consume the
materials at the current average, turn that cost into the outputs' cost, and
answer with `movements-applied` (or `movements-rejected`) without ever
leaving half a run behind. The values must be the ones production fixed — a
second reading of recipes would drift from what the operator confirmed.

## Decisions

**1. The event is the source of the numbers, never a call back.**
The consumer parses `productionRunCompletedDataSchema` and works only from
it. `actualQty`, `goodQty` and `allocationWeight` were computed and frozen by
production inside the transaction that completed the run; re-deriving them
here would make the stock ledger disagree with the document that caused it
the moment a recipe is edited.

**2. Two movements per line, one `seq` list.**
Materials become `PRODUCTION_CONSUME` with a negative quantity, outputs
`PRODUCTION_OUTPUT` with a positive one. The engine's idempotency key is
`PRODUCTION_RUN:{runId}:{itemId}:{seq}`, so `seq` numbers the WHOLE movement
list — materials first, then outputs — instead of restarting at 1 for each
half. A run that consumes and produces the same item (rework) would otherwise
give two different movements the same key and silently lose one.

**3. Cost: consumptions at the current average, then the split, then outputs.**
The consumptions are priced by the engine (rule 2: outbound = current
average) and their `valueBase` is summed; `extraCostBase` is added; the total
is split by `allocationWeight` and each share divided by the output's good
quantity. The outputs are applied in a SECOND engine call, because their unit
cost does not exist until the consumptions have run. `totalValueBase` in the
applied event is the value added to stock (the outputs); the consumption
lines carry the negative side of the same total.

**4. The two engine calls sit in one SQL SAVEPOINT.**
The consumer's transaction is the right unit of work, but the engine throws
`InsufficientStockError` after it has already written the movements of earlier
items — relying on the caller to roll back. Inside the idempotent
transaction, catching that error and publishing `rejected` would COMMIT the
partial consumption. `SAVEPOINT production_run_movements` /
`ROLLBACK TO SAVEPOINT` around both calls makes "a rejection leaves balances
unchanged" a property instead of a comment: the effects are undone, then the
`rejected` event is written in the outer transaction, which commits with
nothing else. Release happens only on success.

**5. An output that produced nothing carries nothing.**
`distributeCost` skips outputs with `goodQty = 0` (there is no stock to hold
the cost) and gives their share to the outputs that did produce; if the whole
run yielded nothing, no output is written and the cost stays where it went —
out with the consumption. Inventing a home for it would put value on stock
that does not exist.

**6. Rounding is absorbed, not dropped.**
Shares are rounded to `valueBase`'s 4 decimals and the remainder lands on the
largest share, so the distributed total equals the material cost plus the
extra cost exactly. That equality is the M3.4 verification item; without the
remainder rule it would fail by a cent on almost any real split.

**7. Rejections are business answers, not retries.**
`allowNegative = false` on a material (or an output item) produces
`inventory.movements-rejected.v1` with the engine's reasons and the message
is acked: retrying the same event would fail identically. M3.5 turns that
reply into the run's `inventoryStatus = FAILED` and its retry/reversal path.

**8. Idempotency is layered, exactly as the purchase side.**
`processed_messages(consumer, message_id)` stops a redelivery of the same
event; the engine's unique `idempotency_key` stops a NEW event id for the
same run (a producer retry, an operator replay). When every movement already
exists, `applied` is empty and no reply event is published — the run was
already reported.

**9. One engine, two consumers, one queue each.**
The runner binds `inventory.production` to `production.run.completed.v1` and
starts the consumer with the same `StockEngine` and `OutboxService` instances
the purchase consumer uses. Production binds no `inventory`-to-`production`
queue yet; M3.5 adds the reply consumer on production's side.

## Consequences

- Inventory's `stock_movements` for a run are exactly: N consumptions
  (negative) + M outputs (positive, at the split cost), with
  `sourceType = PRODUCTION_RUN` and `sourceId = runId`.
- Finance (M3.5/M4) reads cost from `movements-applied` and never re-costs.
- The rejection path is already exercised end to end with a strict material;
  M3.5 only needs to consume the reply.
- The savepoint is inside the consumer, not the engine: other callers of the
  engine keep the "throw and let my transaction roll back" contract.
