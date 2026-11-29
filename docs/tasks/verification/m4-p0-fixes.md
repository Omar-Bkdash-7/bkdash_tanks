# Verification — the M4 review's P0 gaps are closed

Scope (the first three items of `docs/tasks/verification/m4-review.md`'s P0
list):

- `scripts/k8s-up.sh` — `SERVICES` / `MIGRATED_SERVICES`
- `.github/workflows/images.yml` — the build matrix
- `deploy/k8s/base/migrations/sales-job.yaml` — the seed
- `deploy/k8s/base/sales/invoices-monitor-cronjob.yaml` (new)
- `deploy/k8s/base/sales/invoices-reconcile-cronjob.yaml` (new)
- `deploy/k8s/base/sales/kustomization.yaml` — both new CronJobs

## What was checked, and how

### 1. The manifests render

```
kubectl kustomize deploy/k8s/overlays/dev/apps
kubectl kustomize deploy/k8s/overlays/dev/migrations
kubectl kustomize deploy/k8s/overlays/dev
```

All exit 0. The apps overlay now carries three CronJobs — `sales-returns-monitor`
(`'*/5 * * * *'`), `sales-invoices-monitor` (`'*/5 * * * *'`) and
`sales-invoices-reconcile` (`17 * * * *`) — each with `image: bkdash/sales:local`
after the overlay's tag rewrite, so the Jobs run the same image the Deployment
does.

The migrations overlay carries six Jobs: `migrate-auth`, `migrate-inventory`,
`migrate-notification`, `migrate-procurement`, `migrate-production`,
`migrate-sales`. `migrate-sales` renders the chained command

```
node scripts/prisma-loop.mjs migrate-deploy sales && node scripts/prisma-loop.mjs db-seed sales
```

which is the auth Job's shape (one container, seed after migrate — a second
container would race the migration).

### 2. The scripts parse

```
bash -n scripts/k8s-up.sh
```

Exit 0. The two lists are now

```
SERVICES=(auth notification gateway inventory procurement production sales)
MIGRATED_SERVICES=(auth notification inventory procurement production sales)
```

`SERVICES` and the images workflow's matrix agree with the seven bases in
`deploy/k8s/base/`; `MIGRATED_SERVICES` agrees with the six Jobs the migrations
kustomization renders — so `kubectl delete job` and every `wait` name an
object that exists.

The workflow's matrix:

```
service:
  [auth, notification, gateway, inventory, procurement, production, sales]
```

### 3. The seed is reachable from the image

The migrate stage of the Dockerfile copies `apps/` whole and `apps/sales/`
already declares the seed (`prisma.config.ts` → `node prisma/seed.mjs`); the
loop script maps `SALES_DATABASE_URL` onto `DATABASE_URL` for `db-seed`, which
the Job supplies from the `bkdash-db` triple. `apps/sales/test/schema.int-spec.ts`
runs the same seed twice against an empty database and asserts it is repeatable,
so the idempotency the Job relies on is already covered.

### 4. The CronJob wiring matches the reference

Both new CronJobs use the returns monitor's transport verbatim:
`node scripts/ops/rpc-call.mjs <queue> <json>`, `RPC_RABBITMQ_URL` composed from
the `bkdash-infra` Secret's `RABBITMQ_DEFAULT_USER`/`RABBITMQ_DEFAULT_PASS`,
`concurrencyPolicy: Forbid`, `startingDeadlineSeconds`, backoff 1, history 3/3,
`ttlSecondsAfterFinished`, and the same container hardening. Those Secret keys
exist in `deploy/k8s/overlays/dev/secrets.example.yaml` (lines 72–73) and are
the ones the sales Deployment already reads.

Payloads: `sales.invoices.monitor` gets `{"olderThanMinutes":15,"limit":50}` —
`invoiceMonitorMessageSchema` defaults and bounds both fields (1–1440 / 1–200).
`sales.invoices.reconcile` gets `{}` — `salesReconcileMessageSchema` is
`{customerId?: uuid}.strict()`, so an empty object means "sweep the whole
ledger". `rpc-call.mjs` checks the reply's `ok`, not its shape, so the monitor's
`ok: true` and the reconcile's answer both exit 0.

### 5. Lint

`npm run lint` — run below, see the task's final message (0 warnings, 0 errors).

### 6. A real cluster run — every CronJob creates a Job that succeeds

Docker came back, the `bkdash` kind cluster was re-used, and `npm run k8s:up`
ran to completion (see the run log below). What the run itself proved:

```
kubectl -n bkdash get jobs
migrate-auth / -inventory / -notification / -procurement / -production / -sales  Complete 1/1
sales-invoices-monitor-29920910                                                 Complete 1/1  3s
sales-returns-monitor-29920910                                                  Complete 1/1  3s
```

`migrate-sales`'s log ends with `"The seed command has been executed."` /
`prisma-loop — db-seed ok for: sales`, so the chained seed in the Job is what
created the price lists and the WALKIN customer — the gap the review found.

```
kubectl -n bkdash get cronjob
sales-invoices-monitor     */5 * * * *   LAST SCHEDULE 101s
sales-invoices-reconcile   17 * * * *    LAST SCHEDULE <none>
sales-returns-monitor      */5 * * * *   LAST SCHEDULE 101s
```

The reconcile runs hourly, so it was triggered from its own template rather
than waited for:

```
kubectl -n bkdash create job --from=cronjob/sales-invoices-reconcile sales-invoices-reconcile-check
kubectl -n bkdash wait --for=condition=complete job/sales-invoices-reconcile-check
```

Results, one row per Job — the reply line and the container's exit code:

| Job | log | exit |
| --- | --- | --- |
| `sales-invoices-monitor-29920910` (scheduled) | `{"result":{"ok":true,"examined":0,"republished":[]}}` | **0** |
| `sales-invoices-reconcile-check` (from the CronJob) | `{"result":{"ok":true,"checked":0,"repairs":[]}}` | **0** |
| `sales-invoices-monitor-29920915` (the next tick, 5 min later) | `{"result":{"ok":true,"examined":0,"republished":[]}}` | **0** |
| `sales-returns-monitor-29920910` (scheduled, reference) | `{"result":{"ok":true,"cutoff":"…","examined":0,"republished":[]}}` | **0** |

So both new CronJobs build a Job, the Job's pod reaches the broker through the
`bkdash-infra` wiring, the sales service answers on its queue, and the Job ends
`Complete` with exit 0 rather than the 2 that a brokerless or wrong-queue call
would produce. The monitor produced a second Job on its next five-minute tick
with the same exit code, so the schedule itself — not just a hand-made Job —
works.

The `k8s:up` run needed one repair before it could reach the Gateway: the Helm
release `eg` sat in `failed` (last night's install timed out), and
`k8s-up.sh` only asks `helm status` whether the release exists, so it skipped
the install and waited 13 hours on a Gateway with no controller. A
`helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm --version
v1.10.0 -n envoy-gateway-system` created the controller, the managed Envoy
deployment came up `1/1`, and the Gateway reported `PROGRAMMED True` — after
which the same `k8s:up` run printed its Ready block. That check is worth
tightening (a `failed` release should be upgraded, not trusted), but it is a
follow-up: it is not one of the P0 items.

## Not checked

- The counts are zero because the ledger is empty on a fresh cluster: no
  invoice is CONFIRMING and no allocation disagrees with a cached `paidAmount`.
  What is proven is the scheduling, the broker wiring and the handler round
  trip, not the repair of a drifted row — that is `reconciliation.service.ts`'s
  own integration coverage.
- Only one full `k8s:up` run was observed; nothing exercises a *later* tick of
  the reconcile schedule (the `17 * * * *` slot was reached by `create job`
  instead of by the controller's timer).
