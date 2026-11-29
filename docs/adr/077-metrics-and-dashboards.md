# ADR 077 — Metrics on every pod, Prometheus and Grafana beside the platform

- Status: accepted (M6.9)
- Date: 2026-11-24

## Context

M6.9 asks for the first half of observability: `/metrics` in every service with
`prom-client` (request count and duration, the Node defaults, processed and
failed events, the age of the oldest unpublished outbox row), the broker's
prometheus plugin, Prometheus and Grafana as plain Deployments, and two
provisioned dashboards — service health and messaging. No alerting, and the
scrape endpoint must never be reachable through the public Gateway.

The platform already had three observability-adjacent pieces: `/health/ready`
(M6.2) answers "is this pod able to serve", structured logs with correlation
ids answer "what happened to this request", and the chaos drill (M6.8) proves
invariants. None of them answers "what is the request rate right now" or "is a
queue growing because its consumer died" — the two questions the milestone
picks as its acceptance criteria.

## Decision

### 1. One registry in `@bkdash/common`, recorded by the shared layers

`libs/common/src/metrics` owns a module-level `prom-client` `Registry` with the
defaults under the `bkdash_` prefix, and exports the four metric families. All
apps register `MetricsModule.forRoot({ postgresUrl })`, which:

- serves `GET /metrics` (text format, `no-store`) from a controller that is
  never under `/v1`;
- installs a global interceptor counting every HTTP request and timing it;
- when a database URL is present, starts a collector that samples
  `outbox_events` every 15 s into `bkdash_outbox_oldest_unpublished_seconds`.

The event consumers in `libs/messaging` increment the processed and failed
counters in the base class, so every service that consumes events is measured
without touching a single handler. A failure is labelled with where the message
went (`retry` or `dlq`), not with the error text: an error message is unbounded
cardinality.

The route label is the Nest route template (`/v1/invoices/:invoiceId`), never
the concrete path. A document id in a label is one time series per document.

### 2. `/metrics` is a pod surface, not an API surface

The HTTPRoute now matches only `/v1`, `/docs`, `/docs-json` and `/health`
(M6.7 had `/`). Gateway API `PathPrefix` matches whole segments, so
`/docs-json` is its own match — the drill's first k6 run returned 404 for it
until the rule was added. A request for `/metrics` through the Gateway is
therefore a 404 **at Envoy**, before the app sees it — the milestone's wording
("returns 404 or 403"). The
gateway's JWT guard and throttler still treat `/metrics` as always-public, like
the health probes, because Prometheus scrapes the pod directly and the shared
controller cannot carry the gateway's `@Public` decorator.

Prometheus discovers pods by annotation (`prometheus.io/scrape`,
`prometheus.io/port`, `prometheus.io/path`), not by a static list: adding a
service later is three lines in its template, and a service that should not be
scraped simply has no annotation. Discovery uses the API server through a
namespaced Role that can only read pods.

### 3. RabbitMQ's own plugin provides the queue numbers

`rabbitmq_prometheus` is enabled by mounting `/etc/rabbitmq/enabled_plugins`
from a ConfigMap (a file, not a `rabbitmq-plugins enable` call at boot) and
exposes port 15692. Queue depth, unacked messages and dead-letter depth are
broker facts; re-deriving them in the app would mean an HTTP call per queue and
a second source of truth.

### 4. Observability is opt-in, not part of `base`

`deploy/k8s/base/observability` is a self-contained kustomization that the
base list does **not** include. Prometheus (128Mi–384Mi, 6 h retention) plus
Grafana (128Mi–320Mi) cost about half a gigabyte; the WSL2 dev cluster has
little to spare, so the stack is applied when dashboards are wanted:

```sh
kubectl apply -k deploy/k8s/base/observability
```

The dashboards are ConfigMaps mounted read-only and provisioned by file; with
`allowUiUpdates: false` they cannot drift. Grafana is anonymous **Viewer** over
a ClusterIP Service reached by `kubectl port-forward`: it never leaves the
cluster, and the ADR records that exposing it needs real authentication first.

### 5. NetworkPolicy additions, not relaxations

The namespace is default-deny (M6.6). Two new policies make scraping possible
and nothing else: Prometheus may reach ports 3000, 15692 and 9090 of namespace
pods, and Prometheus/Grafana may egress to the same ports plus the API server's
6443 (pod discovery in kind, which is the node itself). The management port,
SMTP and every other port keep their existing rules.

## Consequences

- The dashboards answer both acceptance questions with the queries the panels
  run: `sum by (queue) (rabbitmq_queue_messages{queue!~".*\\.dlq"})` climbs
  while a consumer is stopped and drains when it restarts; request rate, 5xx
  ratio and p95 follow a k6 run.
- Memory grows by ~250Mi with the stack applied and ~0 without it.
- Every service's `/metrics` is unauthenticated inside the cluster. That is
  acceptable because NetworkPolicy limits who can reach the port and the
  Gateway route never forwards the path; a future exporter added outside the
  namespace needs a rule, which is the intended friction.
- The outbox age gauge reads the database once every 15 s per service with a
  single-connection pool. A database outage keeps the last value and logs at
  debug once; readiness remains the single reporter of a lost database.
- No Alertmanager, no long-term storage, no kube-state-metrics or
  node-exporter. Those are the next milestone's problem if they are wanted; the
  annotation contract makes adding them a scrape-config change, not a rewrite.
