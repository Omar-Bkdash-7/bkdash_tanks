# ADR-055 — Monitors run as CronJobs that speak the broker, not as HTTP routes

**Status:** accepted (M4.9.3 follow-up, before M4.12)
**Context:** `sales.returns.monitor`, `sales.invoices.monitor` and the
`paidAmount` reconciliation are periodic repairs, not user actions.

The platform has exactly one REST surface (the gateway, ADR-030) and it exists
for people: it authenticates a person, checks that person's permissions and
answers in that person's shape. A monitor has none of those. It has no user,
its input is a clock, and its output is a log line an operator reads from a
Job's status.

The three ways to reach an RPC from Kubernetes were:

1. **A route on the gateway.** `POST /v1/returns/monitor` — then the monitor
   needs a token. Either a long-lived machine identity (a credential to store,
   rotate and leak) or a public route (an unauthenticated trigger). It also
   puts a write-shaped endpoint in the API documentation customers read.
2. **A separate monitor service.** A whole deployment, health checks and a
   second copy of the sales configuration, for a function that runs for two
   seconds every five minutes.
3. **A one-shot pod in the service's own image.** It already carries
   `amqplib`, the queue names and the same Secret as the service. All it lacks
   is a way to issue a request/reply and turn the answer into an exit code.

**Decision:** option 3. `scripts/ops/rpc-call.mjs` is a generic caller —

```
node scripts/ops/rpc-call.mjs sales.returns.monitor '{"olderThanMinutes":15}'
```

It publishes to the named queue with Direct Reply-To on the same channel, one
correlation id per call, and maps the answer to the Job's exit code:

| exit | meaning |
| --- | --- |
| 0 | the service answered `ok: true` |
| 1 | the service answered `ok: false` — a business refusal the operator sees |
| 2 | no usable answer: broker unreachable, timeout, unparseable reply |
| 64 | bad usage (missing queue, non-object payload, no broker URL) |

The distinction matters: a Job that fails because nobody could be reached and
a Job that fails because the service refused are different alerts. Collapsing
them into "non-zero" hides the one the monitor exists to report.

Each monitor is a `CronJob` beside its service's `Deployment`
(`deploy/k8s/base/sales/returns-monitor-cronjob.yaml`), with
`concurrencyPolicy: Forbid` so a slow run never stacks, and
`startingDeadlineSeconds` so a missed tick is skipped rather than replayed.

**Consequences**

- The monitors need the service's broker URL to be present in the cluster.
  `SALES_RABBITMQ_URL` joins the sales Deployment here; without it the runner
  is a no-op, nothing binds `sales.*`, and every run exits 2 — which is the
  correct, visible failure rather than a silent green.
- The runtime image carries `scripts/ops` (text only). The monitors therefore
  run the same code the image was built from, with no extra build target.
- One caller serves every future monitor: the invoice monitor of M4.12 and the
  reconciliation are a queue name and a payload away.
- The cron schedule lives in `base/`, not in an overlay: the interval is
  business behavior (the window is the service's constant), while overlays
  keep tuning replicas and budgets.
