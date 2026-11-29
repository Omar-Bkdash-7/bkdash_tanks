# 066 — Period reports and the cost side of production

Status: accepted (M5.9.1)

## Context

10-finance.md rule 2 says the period reports (profit and loss, cash flow, tank
cost) are computed from `daily_metrics` and `ledger_entries`, and rule 3 fixes
the profit arithmetic. Two of the four reports the task asks for map straight
onto that data: the P&L sums five metric keys of the base currency, and the
cash flow is the ledger split by account and currency.

Tank cost does not. "Materials from inventory plus fuel and wages distributed
over the period by units produced" needs three numbers finance never received:

- the material cost of a run, which only inventory knows (it prices the
  consumption at the current average and puts that value on the produced stock);
- the cost of the diesel a run burnt, which inventory also prices
  (`fuel_usage_logs` carries a cost only after inventory answers);
- the units produced per item, which the M5.8 projection already has.

`production.run.completed` carries `extraCostBase` and the quantities, not the
material cost, and the fuel event carries no cost at all. Reaching production or
inventory with an RPC at report time would make a report depend on a live
service and contradict rule 2.

## Decision

1. **finance consumes `inventory.movements-applied.v1`** — the event the design's
   own diagram already lists finance as a consumer of — and projects two more
   metric keys inside the consumer transaction:
   - `production.material-cost`, dimension = produced item id: the value of the
     run's `PRODUCTION_OUTPUT` lines (materials at their current average plus the
     run's extra cost), which is exactly the value the produced stock entered at;
   - `production.fuel-cost`, no dimension: the value of a `FUEL_USAGE` answer.

   The design's key list was the M5.8 minimum, not a closed set: a report cannot
   invent a cost it has no fact for, and these are the two facts the tank-cost
   arithmetic needs.

2. **The applied event carries `businessDate` and each line its movement `type`**
   (both additive, both optional). Without the date a backdated run would put its
   cost on the day inventory answered while its units sit on the run's day, and
   a per-period cost per tank would mix two periods. Without the type the sign of
   a line cannot be read: a reversal is the negation of its original, so
   "positive quantity" is an output on the way in and a restocked material on the
   way out. Only the production consumer sets both today.

3. **Reversals come from the documents, not from the mirrors.** A reversed run
   (`production.run.reversed`) mirrors every fact of the run through
   `reverseFacts('ProductionRun', runId)`, and a voided fuel log
   (`production.fuel-usage.voided`, newly bound to `finance.production`) mirrors
   `FuelUsage`. The `movements-applied` events inventory writes for those
   reversals hit the same fact keys and insert nothing on their own.

4. **Wages are a magnitude in the reports.** `wages.paid` is projected signed,
   like the ledger entry behind it (money out, so negative); the P&L and the tank
   cost take its absolute value, while `expenses.total` is already positive.

5. **The short cache lives in the gateway.** finance computes; the gateway owns
   Redis (`GATEWAY_REDIS_URL`) and already keeps rate-limit and revocation state
   there. A report answer is cached per route and period for 30 s
   (`REPORT_CACHE_TTL_SECONDS`), and the cache fails open — a miss, a Redis
   outage or a stale shape recomputes the report. A host without Redis (the e2e
   suites) gets `MemoryReportCache`, the same port in memory.

6. **`reports:read` guards all four routes.** `finance:read` is not enough: the
   permission separates reading the books from booking in them.

## Consequences

- A report is a pure function of finance's own tables: rebuild the projection and
  the report moves with it, stop every other service and it still answers.
- The tank-cost table adds up to the cent because the totals are the sums of the
  rows; the fuel and wage shares are rounded per row, so a period can differ from
  the raw totals by a cent when the units do not divide evenly.
- A period with no units produced distributes nothing: its fuel and wages are
  reported as zero, which is the honest answer to "per tank" with no tank.
- finance now consumes from four producers plus inventory; a fifth queue,
  `finance.inventory`, keeps that backlog away from wages and payments.
