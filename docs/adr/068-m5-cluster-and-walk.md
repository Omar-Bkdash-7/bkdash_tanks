# 068 — The M5 cluster surface and the walk that proves it

Status: accepted (M5.10)

## Context

M5.10 closes the milestone: the people-and-money services join the kind
platform, the image matrix carries them, and `scripts/smoke-m5.sh` extends the
M4 scenario with wages, an advance, an expense and a currency exchange, then
compares the profit-and-loss and cash-flow reports with a hand-computed table.

Three things stood in the way.

- hr was already in the cluster (M5.1), but finance was only half wired: its
  base Deployment still read an optional `finance-db` Secret nobody creates,
  had no broker URL, had no migration Job, and was absent from the dev overlay,
  `scripts/k8s-up.sh` and the image matrix. A service missing from those lists
  is never built, never migrated and never waited on.
- M5.5 and M5.6 built the finance documents as RPCs only. Nothing in the task
  list asked for their HTTP routes, so `accounts`, `expense-categories`,
  `expenses` and `transfers` had no gateway surface — and the walk's "expense"
  and "currency exchange" steps are HTTP steps against the platform.
- `scripts/smoke-m4.sh` had not been run since the balances contract was
  paginated: it still asked `/v1/stock/balances?itemId=...`, which the route now
  refuses as an unknown key.

## Decision

1. **finance joins the cluster exactly as hr did.** Its Deployment composes
   `DATABASE_URL` from the `FINANCE_DB_*` triple of `bkdash-db` and reads the
   broker from `bkdash-infra`; `migrate-finance` applies the migrations and then
   runs the finance seed in the same container (categories and one default
   cashbox per currency — the account rule 4 books to). `finance` is added to
   the dev apps overlay, to both arrays of `scripts/k8s-up.sh` and to the image
   matrix. One password, one place to rotate it, and a pod that cannot start
   against a schema that does not exist yet.

2. **The HTTPRoute does not change.** The gateway is the single backend of the
   platform and serves or refuses each path itself; a rule per domain would put
   the routing table in two places. The route file records the new surface in
   its comment and is proven through the same address (the new paths in
   `/docs-json`, 401 from `/v1/payroll`).

3. **Four thin gateway controllers give the finance documents an HTTP door.**
   `GET /v1/accounts`, `GET /v1/expense-categories`, `POST/GET /v1/expenses`
   and `POST/GET /v1/transfers` forward the existing contract messages with the
   actor from the verified token, map `{ ok: false, reason }` through the
   common refusal table, and add no arithmetic: the second amount of an exchange
   is still derived inside finance, and the ledger entry is still written there.
   Reading is `finance:read`, writing `finance:write`; `/v1/reports` stays
   `reports:read` so seeing the books is still separate from booking in them.

4. **`scripts/smoke-m5.sh` is the M4 walk plus one more act.** It runs
   `smoke-m4.sh` (the scenario is cumulative: the reports include its sale),
   signs in again, records a worker, a rate, a present day, a 50,000 advance, a
   10,000 bonus and a 5,000 deduction, calculates and pays a one-day payroll
   (55,000 net), records a 200,000 rent expense and exchanges 100 USD at 15,000,
   then polls the reports until the projected numbers match the table printed
   in the script's header.

5. **The table is per factory day.** The projections and the reports are keyed
   by business date, so a second walk on the same day adds its sales and costs
   on top; a fresh cluster or a new day is what makes the comparison meaningful.
   That is stated in the script rather than left as a surprise.

6. **A smoke that is never run rots.** The walk reads balances by
   `search=<sku>` and extracts the row, matching the paginated contract (the
   route has no `itemId` filter), instead of the stale `?itemId=` the script
   carried. The M5 walk is what caught it.

7. **The ledger's topic bindings end in `#`, not `*`.** Running the walk showed
   that `sales.payment.received.v1` and `hr.advance.paid.v1` never reached
   finance: `*` in an AMQP topic is exactly one word, so the three-word
   `sales.payment.*` and `hr.advance.*` matched nothing and the broker answered
   `NO_ROUTE (312)` — the outbox kept the row with that error, and the reports
   were simply missing the money. `hr.wage.paid.*` (four words) matched, which
   is why wages arrived and payments did not. The four trailing-`*` patterns are
   `#` now, the list lives in `finance-bindings.ts` beside the consumer, and a
   unit spec routes every handled event type through the broker's actual
   matching rule.

8. **Infra images name their registry.** The kind node here cannot reach the
   registry reliably, and its CRI does not resolve a bare `postgres` against a
   copy preloaded with `kind load`; `docker.io/library/postgres:18-alpine` is
   found immediately. Writing the registry out costs nothing on a machine with
   network and makes an offline node work.

## Consequences

- `npm run k8s:up` now builds, loads, migrates and waits on nine services and
  eight schema Jobs; finance's ledger and projections come up with the platform
  rather than by hand.
- The exchange is visible on both accounts and cancels in the base total:
  `netBase` is the cash movement, not the revenue, and the table says so.
- The walk's numbers are the acceptance proof for M5 as a whole: one sale, one
  return, one wage, one advance, one expense and one exchange, with the two
  reports matching to the cent.
- The four new routes are a surface M5.5/M5.6 left unbuilt, not a new business
  rule: the contracts, permissions and refusals already existed.
- The hand table follows the report's conventions: `outflow` is the negative
  side, and each row is in its account's currency — so the 20 USD receipt is USD
  20 and 400 SYP of base value, and `netBase` is −304,000, not −304,600.
- A binding is as load-bearing as a handler. The walk is what proved it; the
  binding spec is what keeps a new versioned event type from silently missing
  its queue.
