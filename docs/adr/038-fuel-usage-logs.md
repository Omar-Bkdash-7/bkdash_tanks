# ADR-038 — Fuel usage logs (M3.6)

Status: accepted (M3.6).

## Context

The plant burns fuel outside any single run: the generator runs all day. The
design puts the log on the EQUIPMENT with an optional run link and lets the
reports distribute the cost over the period (07-production.md
`fuel_usage_logs`). M3.6 adds the document, its consumption in inventory, and
the void that takes it back.

## Decisions

**1. The log belongs to the equipment; the run is optional.**
`runId` is a nullable link, exactly as the design says, because a generator
serves the whole plant. Making it mandatory would force the supervisor to
invent a run for every hour of diesel.

**2. The fuel item's snapshot comes from inventory at entry.**
`production` has no catalogue: it calls `inventory.items.resolve` (the same
RPC recipes and runs use) and stores `fuelSku`, `fuelName`, `unitCode`. An
unknown item is `fuel_item_not_found`, refused before any row exists — a log
that inventory cannot consume would otherwise become a permanent `FAILED`.

**3. Quantity must be positive.**
Zero diesel is not a log; it is a typo. The service refuses
`invalid_quantity` before writing.

**4. Cost is inventory's, and it comes back in the reply.**
`production.fuel-usage.recorded.v1` carries only what production knows
(usage, item, quantity, equipment, date). Inventory consumes it as
`FUEL_CONSUMPTION` at the current average and answers with
`unitCostBase`/`valueBase`; the reply consumer stores them on the log. A void
reversal's reply does not overwrite them (the log's status is VOIDED).

**5. A log is voided, never edited.**
`void` locks the row, requires CONFIRMED, and refuses while
`inventoryStatus = PENDING`: inventory may still be applying the consumption,
and voiding mid-flight could leave a movement nobody reverses. Otherwise the
log becomes VOIDED with `voidedAt/By/Reason`.

**6. The void event is published only when there is something to reverse.**
A log whose consumption inventory never applied (FAILED, or never required)
is voided without an event: the ledger has no movement to take back. When it
was APPLIED, `production.fuel-usage.voided.v1` is published and inventory
reverses the original with `reversalOfId`, inside a savepoint (a refused
reversal answers `rejected` and changes nothing).

**7. Fuel joins the `inventory.production` queue.**
The topology is one queue per (consumer, producer) pair, so the production
consumer routes by event type: runs (M3.4/M3.5) and fuel (M3.6) share it. A
second consumer on the same queue would compete for messages and each would
ack what it does not own.

## Consequences

- Fuel cost reaches the reports through the log's `totalCostBase`, and the
  stock balance falls at the average — no second price list anywhere.
- A void is a new movement, so the fuel ledger reads as a history, not as a
  corrected number.
- M3.7's reports group by equipment and period; `runId` is a convenience, not
  the attribution.
