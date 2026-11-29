# ADR-039 — Production reports, gateway routes and the M3 cluster walk (M3.7)

Status: accepted (M3.7).

## Decisions

**1. Reports read documents, not a data warehouse.** The three reports are
queries over `production_runs`, `production_run_materials`,
`production_run_outputs` and `fuel_usage_logs`, grouped in the service. They
are small (one plant), read-only, and always agree with the rows the rest of
the system wrote.

**2. Undone production is not reported.** Only COMPLETED runs and CONFIRMED
logs are counted: a REVERSED run and a VOIDED log describe production that was
taken back (M3.5/M3.6), and counting them would count the same diesel twice.

**3. Waste is computed from the entry.** `wasteQty = actualQty - plannedQty`
and `wastePercent` is that over the plan; the report never takes a difference
as input, so it cannot disagree with what the supervisor confirmed.

**4. The gateway stays a translation layer.** `/v1/equipment`, `/v1/boms`,
`/v1/production-runs`, `/v1/fuel-usage` and the three report routes are thin
controllers over one contract message each, guarded by
`production:read`/`production:write`; the actor comes from the token.

**5. The HTTPRoute needs no change.** Its single `/` prefix already sends
everything to the gateway, which owns the production routes.

**6. The cluster pieces are the M2.12 set, one service wider.** A migration
Job, the app in `overlays/dev/apps` with a `:local` tag, and the images matrix
grown to six services. `scripts/smoke-m3.sh` asserts 118.75 per unit and 5 of
waste.
