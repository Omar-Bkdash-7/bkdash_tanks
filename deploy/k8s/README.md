# Kubernetes (kind) — the platform

The local platform of docs/tasks/m1.md. Compose remains the fast loop for
the services; kind is where the same pieces run as they will in a cluster.

    npm run k8s:up      # create the cluster if needed, build/load, migrate, apply, wait
    npm run k8s:down    # delete the kind cluster

The kind node publishes host port 8080, the same port the compose `apps`
profile publishes for the gateway (M1.10). Only one can hold it: stop the
compose gateway before `k8s:up` (`docker stop bkdash-gateway`, or
`docker compose --profile apps down`). The script checks the port and names
the container in the way instead of failing inside kind.

## What comes up

Infrastructure (M1.11):

| Piece | Shape | Address inside the cluster |
| --- | --- | --- |
| PostgreSQL 18 | StatefulSet, 2Gi claim, init ConfigMap | `postgres:5432` |
| Redis 8 | StatefulSet, 1Gi claim, `appendonly` | `redis:6379` |
| RabbitMQ 4.3 | StatefulSet, 1Gi claim, management on | `rabbitmq:5672`, `rabbitmq:15672` |
| Mailpit v1.33.1 | Deployment, ephemeral inbox | `mailpit:1025`, `mailpit:8025` |

Applications (M1.12.1):

| Piece | Shape | Address inside the cluster |
| --- | --- | --- |
| auth | Deployment, probes, 1 replica | `auth:80` → 3000 |
| notification | Deployment, probes, 1 replica | `notification:80` → 3000 |
| gateway | Deployment, probes, **2 replicas** (dev overlay) | `gateway:80` → 3000 |
| inventory | Deployment, probes, 1 replica (M2.12) | `inventory:80` → 3000 |
| procurement | Deployment, probes, 1 replica (M2.12) | `procurement:80` → 3000 |
| `migrate-auth`, `migrate-notification`, `migrate-inventory`, `migrate-procurement` | Job per schema-owning service | runs before the Deployments |

`migrate-auth` also seeds the bootstrap ADMIN (`admin@bkdash.local` by
`deploy/k8s/overlays/dev/secrets.example.yaml`), and `migrate-inventory`
seeds the four measurement units an item needs. Both seeds are idempotent, so
re-running `k8s:up` changes nothing.

inventory and procurement are the M2 pair: procurement publishes
`stock.purchase.confirmed` when an invoice confirms, inventory consumes it and
applies the movement. Their Deployments therefore carry a broker URL as well as
a database URL — a pod without `*_RABBITMQ_URL` boots, passes its probes and
silently stops moving stock, which is exactly what the smoke below catches.

Everything lives in the `bkdash` namespace. The kind node maps host port
8080 to its port 80 (`kind-config.yaml`), and the Gateway API serves on
exactly that address: the managed Envoy service is a NodePort pinned to
node port 80 (see the Gateway API section below).

Only PostgreSQL, RabbitMQ and Redis keep data, in the cluster's own
claims. Mailpit's inbox is an `emptyDir`: a restarted pod starts empty,
which is what a development inbox should do.

## Layout

    kind-config.yaml          one node, host 8080 -> node 80, apiserver
                              NodePort range widened to include 80
    base/                     stage-neutral manifests: namespace + the four
                              infrastructure pieces + the three services +
                              the migration jobs + the gateway-api resources
    overlays/dev/             the namespace pin and the development Secrets
    overlays/dev/migrations/  the schema Jobs (applied before the services)
    overlays/dev/apps/        the five Deployments, the gateway at 2
                              replicas (applied last)
    overlays/dev/secrets.example.yaml   the values the overlay reads (versioned)
    overlays/dev/secrets.yaml           the generated copy (gitignored)

The base never contains a credential. PostgreSQL reads its eight
`<SERVICE>_DB_NAME` / `_USER` / `_PASSWORD` triples and the superuser
password from the `bkdash-db` Secret; Redis and RabbitMQ read
`bkdash-infra`; the services read `bkdash-auth` (OTP pepper and the JWT
pair — the private half reaches `auth` only, the gateway gets the public
half). `npm run k8s:up` copies the example to `secrets.yaml` on first use
(and regenerates it when the copy predates one of the Secrets); edit that
copy for different passwords.

The composite URLs (`DATABASE_URL`, `AUTH_REDIS_URL`, …) are built inside
the pod with Kubernetes' `$(VAR)` expansion from the variables above them,
so each credential is declared once, in the Secret.

## Why the order matters

    kubectl apply -k deploy/k8s/overlays/dev            # infra + secrets
    kubectl apply -k deploy/k8s/overlays/dev/migrations # schema Jobs
    kubectl -n bkdash wait --for=condition=complete job/migrate-auth job/migrate-notification
    kubectl apply -k deploy/k8s/overlays/dev/apps       # Deployments

`npm run k8s:up` does exactly this, after `kind load docker-image` for
`bkdash/{auth,notification,gateway,inventory,procurement,migrate}:local`. Applying one overlay
would create the services at the same moment as the Jobs and let them boot
against a missing schema. The Jobs are deleted before each `up` because a
Job's pod template is immutable and a completed Job would never run again.

## The Gateway API (M1.12.2)

The cluster's HTTP entry point is the Kubernetes Gateway API, served by
[Envoy Gateway](https://gateway.envoyproxy.io) — installed with Helm per
its official quickstart, pinned by version (no `latest`):

    helm install eg oci://docker.io/envoyproxy/gateway-helm \
      --version v1.10.0 -n envoy-gateway-system --create-namespace

`npm run k8s:up` runs this itself (skipping it when the release already
exists) and ships the chart's CRDs, so the manifest tree below needs no
extra CRD step. `EG_VERSION=…` overrides the pin; moving it is a
deliberate `helm upgrade`, not a side effect of re-running.

Four resources in `base/gateway-api/`, all named `bkdash`:

- **GatewayClass `bkdash`** — cluster-scoped, `controllerName`
  `gateway.envoyproxy.io/gatewayclass-controller` (verbatim from the
  quickstart; the class name is ours).
- **Gateway `bkdash`** — one HTTP listener on port 80, in `bkdash`.
- **EnvoyProxy `bkdash`** — the Gateway's infrastructure configuration,
  attached through `Gateway.infrastructure.parametersRef`: it
  strategic-merges Envoy Gateway's managed Envoy Service into a
  **NodePort with `nodePort: 80`**. kind has no LoadBalancer
  implementation; instead of adding MetalLB, the kind node itself
  publishes the entry point — `kind-config.yaml` maps host 8080 to node
  port 80, so `http://localhost:8080` is the Gateway.
- **HTTPRoute `bkdash`** — everything (`/`) arriving at the Gateway goes
  to the `gateway` Service of M1.12.1, whose two replicas Envoy
  load-balances across.

One consequence to know about: NodePort 80 is below the kubeadm default
`service-node-port-range` (30000-32767), so `kind-config.yaml` widens the
apiserver's range to 80-32767. That flag only applies at cluster creation
— an existing M1.11 cluster must be recreated once
(`npm run k8s:down && npm run k8s:up`; the dev cluster is disposable and
`up` re-provisions everything, migrations included).

## Verifying it by hand

    kubectl -n bkdash get pods
    kubectl -n bkdash get pvc
    kubectl -n bkdash get jobs
    kubectl get gatewayclass,gateway,httproute -A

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

The bootstrap script runs once, on the first boot of an empty data
directory; on later boots PostgreSQL finds the databases and skips it.

Like host 8080, host 8025 can hold only one Mailpit: stop the compose
one before the port-forward (`docker stop bkdash-mailpit`) or the
`kubectl port-forward` fails to bind and the smoke reads the wrong
inbox — compose's.

## Not here yet

Resource budgets per stage beyond the generated requests, NetworkPolicies
and HPAs are M6.
