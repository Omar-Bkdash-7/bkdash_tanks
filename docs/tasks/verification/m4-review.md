# M4 review — sales, end to end, with fresh eyes

Scope: every item of `docs/tasks/m4.md` against the code, the manifests and the
tests, plus the deployment path that is supposed to run them.

## Verdict

The **domain** work is complete and well built: customers, price lists, orders,
reservations, invoices and the saga, payments, returns, statements/aging/
reconciliation, the gateway routes and the customer app, with real tests.

The **delivery** work (M4.12) is where M4 is not finished: the documented
cluster entry point does not know about sales or production, the sales seed
never runs in a cluster, and two of M4.12's three CronJobs do not exist.

## Gates that pass (run now)

```
npm test              → 70 files, 571 tests passed
npm run lint          → 0 warnings, 0 errors (409 files)
npm run prisma:validate → auth, bkdash, inventory, notification,
                          procurement, production, sales: ok
npx tsc -p apps/gateway/tsconfig.app.json --noEmit → clean
```

Not run: `test:int` and `test:e2e` (Docker is down on this machine), the
cluster walk.

## Findings

### P0 — the cluster path does not deploy sales

`scripts/k8s-up.sh` line 52–53:

```sh
SERVICES=(auth notification gateway inventory procurement)
MIGRATED_SERVICES=(auth notification inventory procurement)
```

`production` and `sales` are missing from both. Consequences, in order of
severity:

1. Their images are never built, loaded into kind or restarted by the
   documented entry point — the running pods came from images built by hand.
2. `kubectl apply -k …/migrations` creates their Jobs but the script does not
   wait for them, so the applications overlay can be applied against an
   unmigrated database.
3. The script deletes completed migration Jobs only for `MIGRATED_SERVICES`; a
   completed `migrate-sales`/`migrate-production` from the previous run is
   skipped forever (a Job's pod template is immutable), so **later migrations
   for those two services silently never apply**.

`.github/workflows/images.yml` has the same hole: the matrix is
`[auth, notification, gateway, inventory, procurement, production]` — no
`sales`, so `ghcr.io/<owner>/bkdash-sales` is never published.

### P0 — the sales seed never runs in a cluster

`deploy/k8s/base/migrations/sales-job.yaml` runs `migrate-deploy` only. The
auth, inventory and procurement jobs chain `&& node scripts/prisma-loop.mjs
db-seed <service>`; sales does not, and nothing else calls `db-seed sales`.

So a cluster has **no `WALKIN` customer and no `RETAIL`/`WHOLESALE` price
lists** (M4.1). A customer created without a price list has no default to fall
back to (`no_price` on every order), and a cash sale typed on the walk-in
customer finds no such customer. The seed exists and is idempotent; it is
simply not wired.

### P0 — two of M4.12's three CronJobs are missing

`sales.invoices.monitor` and `sales.invoices.reconcile` are fully implemented
and served (`apps/sales/src/rpc/sales-rpc.runner.ts:240,254`), but
`deploy/k8s/base/sales/` ships only `returns-monitor-cronjob.yaml`. An invoice
stuck in `CONFIRMING` (inventory's reply lost) is therefore never republished,
and a drifted `paidAmount` is never repaired. M4.12 names both.

### P1 — the broker restart leaves every consumer dead

Observed live: after RabbitMQ restarted (15 restarts in one day), every
service's event consumers were gone (`auth.otp.verify` with 1 message and 0
consumers, `notification.otp.send` with 0, `inventory.production` never
re-declared). Only the services that were restarted manually rebound their
topology. The runners call `setupTopology` once in `onApplicationBootstrap`
and install no reconnect path, so a broker blip silently turns a service into a
healthy-looking process that consumes nothing — which is exactly how
production answered 504 for 180 s in the smoke run.

### P1 — `optional: true` on a critical Secret

Production read `DATABASE_URL` from a non-existent `production-db` Secret with
`optional: true`: it booted without a database, skipped Prisma and its RPC
runner, and reported healthy (fixed in `eb6d73b`). The fix is in place; the
pattern is still unguarded — one `optional: true` in a future manifest
repeats it. A cheap guard (a kustomize/CI check that no `DATABASE_URL`
`secretKeyRef` is optional) would close it.

### P1 — `/v1/v1` and no test that would have caught it

Five production controllers declared `v1/` on top of the gateway's global
prefix, so the whole surface answered 404 at its documented path (fixed in
`3901ceb`). Nothing asserted that a documented route is reachable at the path
the OpenAPI lists; a small test over `/docs-json` (every path starts with
`/v1/` exactly once) would catch the next one.

### P2 — the acceptance walk is unproven

`scripts/smoke-m4.sh` exists with the hand-computed table, but it stopped at
step 7 of 14 on both runs (the two defects above, then the cluster died).
Steps 7–14 have never executed. `scripts/smoke-m3.sh` still calls `/v1/boms`,
which works again after the prefix fix but was not re-run.

### P2 — M4.12's CI matrix is absent

`.github/workflows/ci.yml` runs `npm run test:int` as one step. The task asks
for a matrix; the local runs already needed three groups (INT1/INT2/INT3) to
stay within timeouts.

### P3 — smaller notes

- `ReconciliationService.reconcile` loads every non-draft invoice with no
  pagination; fine at this size, a scaling note.
- `httproute.yaml` changed by a comment only: no rule was needed (the gateway
  owns routing), but the task's "update the HTTPRoute" is arguably not met
  literally.
- `sales` runs one replica with no PDB; monitors use `Forbid`, so a slow run is
  safe, but a node drain can still interrupt an RPC.

## What is genuinely good

- Row-level locks before every money write (`FOR UPDATE` in returns, payments,
  the invoice saga and the balance helper) — the classes of double-spend and
  double-restock are addressed at the database, not the request.
- `Idempotency-Key` on every state transition, with `key_conflict` /
  `request_in_progress` as distinct answers.
- Cost hiding lives in the service that owns the numbers (ADR-025), not in the
  gateway's response shaping.
- The customer app derives `customerId` from the session; another customer's
  order id is `not_found`, never `forbidden` (no existence leak).
- Both monitors use their own `status_history` row as the throttle, so the
  cutoff is measured, not counted.
- 15 sales test files, two gateway e2e files for sales, ADRs 046–057.

## Suggested order for the next work

1. `k8s-up`: add `production` and `sales` to both arrays; `images.yml`: add
   `sales`; `sales-job`: chain `db-seed sales`. One small commit each.
2. Two CronJobs from the returns-monitor pattern: `sales-invoices-monitor`
   (`*/5`) and `sales-reconcile` (hourly, `dryRun: false`).
3. Split `test:int` into the three groups the local runs already use.
4. Consumer reconnect (its own task — a broker restart must not need a
   redeploy).
5. Then re-run `scripts/smoke-m4.sh` on a fresh cluster and record the numbers.
