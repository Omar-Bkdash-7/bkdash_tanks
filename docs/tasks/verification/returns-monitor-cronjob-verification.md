# Verification — the stuck-return monitor runs in the cluster

Scope: `deploy/k8s/base/sales/returns-monitor-cronjob.yaml`,
`scripts/ops/rpc-call.mjs`, the sales Deployment's broker wiring and the
runtime image's `scripts/ops`.

## What was checked, and how

### 1. The manifests render

```
kubectl kustomize deploy/k8s/base/sales
```

Exit 0. The output contains `kind: CronJob`, `name: sales-returns-monitor`,
`schedule: '*/5 * * * *'`, and the sales Deployment now carries
`SALES_RABBITMQ_URL` built from the `bkdash-infra` Secret's
`RABBITMQ_DEFAULT_USER`/`RABBITMQ_DEFAULT_PASS`.

### 2. The caller's four outcomes, against a real broker

A local RabbitMQ (the compose stack's, on 5672) and a stub consumer on
`sales.returns.monitor.test` that echoes the payload:

| run | output | exit |
| --- | --- | --- |
| consumer answers `{ok:true,…}` | the reply JSON, printed | **0** |
| consumer answers `{ok:false,…}` | the reply JSON, printed | **1** |
| no consumer, `RPC_TIMEOUT_MS=2000` | `no reply from sales.returns.monitor.test within 2000ms` | **2** |
| no arguments | `usage: rpc-call.mjs <queue> ['<json-object>']` | **64** |

The second row is the point of the exit-code split: a refusal and an outage
are told apart by the Job's status alone.

### 3. The image carries the script

`docker build --build-arg SERVICE=sales -t bkdash/sales:cron-check .` exits 0.
Inside that image:

| run | output | exit |
| --- | --- | --- |
| `scripts/ops/rpc-call.mjs` | the usage line | **64** |
| the CronJob's own arguments, with an unreachable broker | `cannot reach the broker: getaddrinfo ENOTFOUND rabbitmq` | **2** |
| the CronJob's arguments, `--network host`, against the stub consumer | the reply JSON | **0** |

So the exact `command` the CronJob declares resolves, finds `amqplib`, and
completes a round trip without any change to the image's entrypoint.

### 4. Lint

`npm run lint` — 0 warnings, 0 errors on 405 files.

## Not checked

- The CronJob was not applied to a live cluster: the sales base is not yet in
  `deploy/k8s/overlays/dev/apps`, and the `sales-db` Secret the Deployment
  reads does not exist in the dev secrets (both belong to M4.12's "sales
  manifests"). Until that lands the CronJob has no pod to be scheduled into.
- No real `sales.returns.monitor` round trip: the stub proves the transport and
  the exit codes, not the monitor's own behavior (that is covered by the
  returns integration test).
