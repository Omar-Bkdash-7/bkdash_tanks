# Verification — sales in the dev cluster, and the monitor running for real

Scope: `deploy/k8s/overlays/dev/apps` (+ base/sales), the new `sales-db`
Secret, `deploy/k8s/base/migrations/sales-job.yaml`, and the proof that the
returns-monitor CronJob schedules a Job that succeeds in the cluster.

## What was missing

`base/sales` existed but no overlay referenced it, the Deployment's
`sales-db` Secret did not exist, and there was no migration Job for the sales
schema. The CronJob from the previous change was therefore correct and inert.

## Changes

- `deploy/k8s/overlays/dev/apps/kustomization.yaml`: `base/sales` in the
  resources and `bkdash/sales: local` next to the other tags.
- `deploy/k8s/overlays/dev/secrets.example.yaml`: a `sales-db` Secret whose
  `url` is the `SALES_DB_*` triple of `bkdash-db` (`bkdash_sales_user` /
  `bkdash_dev_sales` / `bkdash_sales`).
- `deploy/k8s/base/migrations/sales-job.yaml` + its kustomization entry: the
  migrate stage pointed at the sales schema, the same shape as procurement's.

## Verified with kubectl

```
docker build --build-arg SERVICE=sales -t bkdash/sales:local .
kind load docker-image bkdash/sales:local --name bkdash

kubectl -n bkdash get secret sales-db -o jsonpath='{.data.url}' | base64 -d
  → postgresql://bkdash_sales_user:bkdash_dev_sales@postgres:5432/bkdash_sales

kubectl kustomize deploy/k8s/overlays/dev/migrations | kubectl apply -f -
kubectl -n bkdash wait --for=condition=complete job/migrate-sales
  job.batch/migrate-sales condition met
  logs: "prisma-loop — migrate-deploy ok for: sales"

kubectl apply -k deploy/k8s/overlays/dev/apps
  deployment.apps/sales created, cronjob.batch/sales-returns-monitor created
kubectl -n bkdash rollout status deployment/sales
  deployment "sales" successfully rolled out   (pod 1/1 Running)
logs: {"queues":[… "sales.returns.monitor" …],"msg":"sales.rpc.serving"}
```

## The CronJob, actually running

A Job created from the CronJob's own template:

```
kubectl -n bkdash create job --from=cronjob/sales-returns-monitor returns-monitor-proof
kubectl -n bkdash wait --for=condition=complete job/returns-monitor-proof
  job.batch/returns-monitor-proof condition met
logs: {"result":{"ok":true,"cutoff":"2026-11-20T18:44:30.059Z","examined":0,"republished":[]}}
status.succeeded: 1
```

And the schedule itself fired, without any manual step:

```
kubectl -n bkdash get cronjob sales-returns-monitor   → LAST SCHEDULE 2026-11-20T19:00:00Z
kubectl -n bkdash get jobs
  sales-returns-monitor-29920020   Complete   1/1   3s   12s
```

So the chain is live end to end: CronJob → Job → pod in the sales image →
`scripts/ops/rpc-call.mjs` → `sales.returns.monitor` on the broker → the sales
service answers `ok: true` → the Job's exit code is 0.

## Notes and limits

- **Corrected after review:** the sales credentials are no longer written
  twice. The Deployment composes `DATABASE_URL` from `bkdash-db`'s
  `SALES_DB_*` triple, exactly as inventory does, and the `sales-db` Secret is
  gone from the example, the generated file and the cluster. One password,
  one key to rotate; `migrate-sales` reads the same triple.
- Applying the apps overlay also created the `production` Deployment (it was
  already listed there but never applied). Its image did not exist in the
  node, so it was built and loaded to leave the cluster healthy; that is not
  part of this change.
- `examined: 0` is expected: the cluster's sales database is new, so there is
  no stuck return yet. The monitor's behavior with data is covered by the
  integration test.
- `kubectl apply -f` on the migration file alone installs the image without
  its tag (`bkdash/migrate` → `:latest`) and the pod cannot pull it; the
  kustomization supplies `:local`. Use `kubectl kustomize … | kubectl apply -f -`.
