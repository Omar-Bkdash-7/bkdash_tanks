# Kubernetes (kind) — the platform

The local platform of docs/tasks/m1.md, reorganised into one base and two
stage overlays by M6.1. Compose remains the fast loop for the services; kind is
where the same pieces run as they will in a cluster.

    npm run k8s:up                  # create the cluster if needed, build/load, migrate, apply, wait
    npm run k8s:down                # delete the kind cluster
    npm run k8s:apply -- dev        # re-apply one stage (schema jobs first)
    npm run k8s:diff -- dev         # what applying it would change (read-only)

The kind node publishes host port 8080, the same port the compose `apps`
profile publishes for the gateway (M1.10). Only one can hold it: stop the
compose gateway before `k8s:up` (`docker stop bkdash-gateway`, or
`docker compose --profile apps down`). The script checks the port and names the
container in the way instead of failing inside kind.

`k8s:up` still generates the development secrets, builds and loads the images,
and waits for the rollouts; `k8s:apply` is the narrower tool — render one
overlay and apply it, without touching the cluster's lifecycle. `k8s:diff`
never writes anything, and exits 1 when it finds a difference (that is its
answer, not a failure).

## What comes up

Infrastructure (M1.11):

| Piece | Shape | Address inside the cluster |
| --- | --- | --- |
| PostgreSQL 18 | StatefulSet, 2Gi claim, generated init ConfigMap | `postgres:5432` |
| Redis 8 | StatefulSet, 1Gi claim, `appendonly` | `redis:6379` |
| RabbitMQ 4.3 | StatefulSet, 1Gi claim, management on | `rabbitmq:5672`, `rabbitmq:15672` |
| Mailpit v1.33.1 | Deployment, ephemeral inbox | `mailpit:1025`, `mailpit:8025` |

Applications (M1.12.1, grown through M5.10):

| Piece | Shape | Address inside the cluster |
| --- | --- | --- |
| auth | Deployment, probes, 1 replica | `auth:80` → 3000 |
| notification | Deployment, probes, 1 replica | `notification:80` → 3000 |
| gateway | Deployment, probes, **2–4 replicas** (the HPA owns the count, M6.3) | `gateway:80` → 3000 |
| inventory | Deployment, probes, 1 replica | `inventory:80` → 3000 |
| procurement | Deployment, probes, 1 replica | `procurement:80` → 3000 |
| production | Deployment, probes, 1 replica | `production:80` → 3000 |
| sales | Deployment, probes, 1 replica + 3 CronJobs | `sales:80` → 3000 |
| hr | Deployment, probes, 1 replica | `hr:80` → 3000 |
| finance | Deployment, probes, 1 replica | `finance:80` → 3000 |
| `migrate-auth`, `migrate-notification`, `migrate-inventory`, `migrate-procurement`, `migrate-production`, `migrate-sales`, `migrate-hr`, `migrate-finance` | Job per schema-owning service | runs before the Deployments |
| `maintenance-<service>` | one retention CronJob per database (M6.4), `scripts/ops/maintenance.mjs` | nightly, 03:10–03:45 |
| `notification-daily-summary` | CronJob, the owner's daily email (M6.4) | 07:00 |
| `procurement-suppliers-reconcile` | CronJob calling an RPC (M6.4) | hourly at :27 |
| `postgres-backup` | CronJob, `pg_dump -Fc` of the eight databases to the `postgres-backup` claim, keep 7 (M6.5) | 02:15 |
| `rabbitmq-definitions-backup` | CronJob, broker definitions to the same claim, keep 7 (M6.5) | 02:50 |

`migrate-auth` also seeds the bootstrap ADMIN (`admin@bkdash.local` by
`deploy/k8s/overlays/dev/secrets.example.yaml`), `migrate-inventory` seeds the
four measurement units an item needs, `migrate-sales` the price lists and the
WALKIN customer, and `migrate-finance` the expense categories and default
cashboxes. Every seed is idempotent, so re-running `k8s:up` changes nothing.

inventory, procurement, sales, hr and finance also carry a broker URL: a pod
without `*_RABBITMQ_URL` boots, passes its probes and silently stops consuming,
which is exactly what the smoke walks catch.

Everything lives in the `bkdash` namespace. The kind node maps host port 8080
to its port 80 (`kind-config.yaml`), and the Gateway API serves on exactly that
address: the managed Envoy service is a NodePort pinned to node port 80 (see
the Gateway API section below).

Only PostgreSQL, RabbitMQ and Redis keep data, in the cluster's own claims.
Mailpit's inbox is an `emptyDir`: a restarted pod starts empty, which is what a
development inbox should do.

The `postgres-backup` claim is separate from PostgreSQL's data claim: the daily
dumps and the RabbitMQ definitions land there, seven of each (M6.5). Restoring
is `scripts/ops/restore-database.sh`, documented in
`docs/runbooks/backup-restore.md`. Redis is deliberately not backed up — OTPs
and rate-limit counters are all it holds.

## Layout

    kind-config.yaml                   one node, host 8080 -> node 80, apiserver
                                       NodePort range widened to include 80
    base/                              stage-neutral: namespace, the four
                                       infrastructure pieces, the Gateway API
                                       resources, the schema Jobs and one folder
                                       per service
      network-policies.yaml            default deny, then the paths the
                                       platform uses (M6.6)
      service-accounts.yaml            one account per service, no token
                                       mounted (M6.6)
      <service>/                       deployment.yaml, service.yaml,
                                       kustomization.yaml (sales adds its three
                                       CronJobs, notification the daily summary,
                                       procurement the supplier sweep)
      maintenance/                     the eight retention CronJobs (M6.4)
      patches/pod-lifecycle.yaml       the rolling-update budget, the preStop
                                       and the grace period all nine services
                                       share (M6.2)
      migrations/                      one Job per schema-owning service
      postgres/                        StatefulSet, Service, the bootstrap and
                                       backup/restore scripts as
                                       configMapGenerator sources, the backup
                                       claim and the daily dump CronJob (M6.5)
      rabbitmq/                        StatefulSet, Service, the definitions
                                       export CronJob to that claim (M6.5)
    overlays/dev/                      the local stage: `:local` image tags,
                                       two gateway replicas, the stage label and
                                       the three development Secrets
    overlays/dev/autoscaling.yaml      three HPAs and the gateway PDB (M6.3)
    overlays/dev/secrets.example.yaml  the values the dev overlay reads (versioned)
    overlays/dev/secrets.yaml          the generated copy (gitignored)
    overlays/prod-like/                the production shape: image digests, two
                                       replicas, measured budgets, no secrets
    overlays/prod-like/autoscaling.yaml
                                       three HPAs and a PDB per service (M6.3)

A stage is one directory and three kinds of statement — `images`, `labels`,
`patches` — on top of the same base. Nothing in `base/` is stage-specific: no
tags, no replica counts beyond the development default of one, no credentials,
no resource budgets beyond the modest request every Deployment carries.

### Which stage is which

`dev` is the only stage applied to kind. Its image tags are `local` because
`k8s:up` builds the images from the repository's Dockerfile and loads them with
`kind load docker-image` — nothing is pulled from a registry.

`prod-like` is built and validated, never applied here: it exists so the
manifests a production stage would receive are rendered on every pull request,
and so the differences between stages stay visible as three small files instead
of a fork of the base. Its tags (`1.0.0`) are placeholders for the release the
image workflow publishes; moving one is

    cd deploy/k8s/overlays/prod-like
    kustomize edit set image bkdash/gateway=ghcr.io/<owner>/bkdash-gateway:sha-abc1234

which changes that stage and leaves `dev` — and the base — untouched. It carries
no Secret on purpose: the stage's secret store supplies `bkdash-db`,
`bkdash-infra` and `bkdash-auth`, and the CI check fails if a Secret ever
appears in it.

## Why the order matters

    kubectl kustomize deploy/k8s/overlays/dev      # one render
    npm run k8s:apply -- dev                       # jobs first, then the rest

Kustomize renders a set; it has no ordering. `scripts/k8s-apply.sh` renders the
overlay once and applies the stream in two phases: every `kind: Job` first,
waited on until Complete, then everything else. Applying the whole overlay in
one `kubectl apply` would create the services at the same moment as the Jobs
and let them boot against a schema that does not exist yet. The Jobs are
deleted before they are re-applied because a Job's pod template is immutable
and a completed Job would be skipped forever.

`npm run k8s:up` does the whole sequence: generate the secrets when needed,
create the cluster, install Envoy Gateway, build and load the images, then call
`k8s:apply -- dev` and wait for the rollouts. The images are built *before* the
manifests are applied, so no pod is ever created before its image exists in the
node.

## Secrets

The base never contains a credential. PostgreSQL reads its eight
`<SERVICE>_DB_NAME` / `_USER` / `_PASSWORD` triples and the superuser password
from the `bkdash-db` Secret; Redis and RabbitMQ read `bkdash-infra`; the
services read `bkdash-auth` (OTP pepper and the JWT pair — the private half
reaches `auth` only, the gateway gets the public half). `npm run k8s:up` copies
`overlays/dev/secrets.example.yaml` to `secrets.yaml` on first use and
regenerates it when the copy predates one of the Secrets; edit that copy for
different passwords. `k8s:apply` refuses to render `dev` without it and says
how to create it.

The composite URLs (`DATABASE_URL`, `AUTH_REDIS_URL`, …) are built inside the
pod with Kubernetes' `$(VAR)` expansion from the variables above them, so each
credential is declared once, in the Secret.

## The Gateway API (M1.12.2)

The cluster's HTTP entry point is the Kubernetes Gateway API, served by
[Envoy Gateway](https://gateway.envoyproxy.io) — installed with Helm per its
official quickstart, pinned by version (no `latest`):

    helm install eg oci://docker.io/envoyproxy/gateway-helm \
      --version v1.10.0 -n envoy-gateway-system --create-namespace

`npm run k8s:up` runs this itself (skipping it when the release already exists)
and ships the chart's CRDs, so the manifest tree below needs no extra CRD step.
`EG_VERSION=…` overrides the pin; moving it is a deliberate `helm upgrade`, not
a side effect of re-running.

Four resources in `base/gateway-api/`, all named `bkdash`:

- **GatewayClass `bkdash`** — cluster-scoped, `controllerName`
  `gateway.envoyproxy.io/gatewayclass-controller` (verbatim from the
  quickstart; the class name is ours).
- **Gateway `bkdash`** — one HTTP listener on port 80, in `bkdash`.
- **EnvoyProxy `bkdash`** — the Gateway's infrastructure configuration,
  attached through `Gateway.infrastructure.parametersRef`: it
  strategic-merges Envoy Gateway's managed Envoy Service into a **NodePort with
  `nodePort: 80`**. kind has no LoadBalancer implementation; instead of adding
  MetalLB, the kind node itself publishes the entry point — `kind-config.yaml`
  maps host 8080 to node port 80, so `http://localhost:8080` is the Gateway.
- **HTTPRoute `bkdash`** — everything (`/`) arriving at the Gateway goes to the
  `gateway` Service, whose replicas Envoy load-balances across.

One consequence to know about: NodePort 80 is below the kubeadm default
`service-node-port-range` (30000-32767), so `kind-config.yaml` widens the
apiserver's range to 80-32767. That flag only applies at cluster creation — an
existing M1.11 cluster must be recreated once
(`npm run k8s:down && npm run k8s:up`; the dev cluster is disposable and `up`
re-provisions everything, migrations included).

## Verifying it by hand

    kubectl -n bkdash get pods
    kubectl -n bkdash get pvc
    kubectl -n bkdash get jobs
    kubectl get gatewayclass,gateway,httproute -A

    # the manifests without a cluster
    kubectl kustomize deploy/k8s/overlays/dev | kubeconform -strict
    kubectl kustomize deploy/k8s/overlays/prod-like | kubeconform -strict

    # the eight domain databases of docs/design/01-summary.md
    kubectl -n bkdash exec postgres-0 -- psql -U postgres -lqt

    # the Gateway API entry point (host 8080 -> node 80 -> Envoy -> gateway)
    curl -i http://localhost:8080/health/ready
    scripts/smoke-m1.sh

    # the RabbitMQ UI (login: admin + RABBITMQ_DEFAULT_PASS from the Secret)
    kubectl -n bkdash port-forward svc/rabbitmq 15673:15672

    # the inbox the OTP smoke test reads — run this BEFORE scripts/smoke-m1.sh,
    # which fetches the OTP code from Mailpit's API on localhost:8025
    kubectl -n bkdash port-forward svc/mailpit 8025:8025

To watch the two-replica property directly, delete a gateway pod while
curling — the Service and Envoy route around it:

    kubectl -n bkdash delete pod -l app.kubernetes.io/name=gateway --wait=false

The bootstrap script runs once, on the first boot of an empty data directory;
on later boots PostgreSQL finds the databases and skips it.

Like host 8080, host 8025 can hold only one Mailpit: stop the compose one
before the port-forward (`docker stop bkdash-mailpit`) or the
`kubectl port-forward` fails to bind and the smoke reads the wrong inbox —
compose's.

## Autoscaling and disruption budgets

`k8s:up` installs metrics-server (v0.9.1, pinned official manifest) because a
CPU HPA needs the Metrics API; on kind the server also needs
`--kubelet-insecure-tls`, and the script adds it once. Dev scales the gateway
2→4 at 70% of its CPU request and keeps its PDB at `minAvailable: 1`; prod-like
also scales sales and inventory and gives every service a budget. The resource
requests and limits are measured values, recorded with their measurement table
in `docs/adr/071-m6-hpa-pdb-and-budgets.md`.

A PDB is consulted by **evictions** (a node drain), not by
`kubectl delete pod`: the verification note shows the eviction API refusing the
second pod with `429 TooManyRequests` while the first terminates.

## Shutdown and readiness

Every Deployment takes `maxUnavailable: 0` with `maxSurge: 1`, a 45-second
`terminationGracePeriodSeconds` and a `preStop` of 5 seconds
(`base/patches/pod-lifecycle.yaml`). On SIGTERM a service cancels its RabbitMQ
consumers, lets the handlers already delivered finish (bounded at 5 s), stops
the outbox worker and only then closes its channels. `/health/ready` runs the
dependencies that service serves from — PostgreSQL, RabbitMQ, and Redis for the
gateway and auth — and turns 503 while the pod is draining, so a stopped
database or broker removes the pod from the Service endpoints. The rollout
check is `scripts/k6/gateway-read.js` (see the M6.2 verification note).

## Not here yet

NetworkPolicies and digest pinning are M6.6; observability is M6.9.
