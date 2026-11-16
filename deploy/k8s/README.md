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
| gateway | Deployment, probes, 1 replica | `gateway:80` → 3000 |
| `migrate-auth`, `migrate-notification` | Job per schema-owning service | runs before the Deployments |

Everything lives in the `bkdash` namespace. The kind node maps host port
8080 to its port 80 (`kind-config.yaml`), which is the address the Gateway
API of M1.12.2 will serve on.

Only PostgreSQL, RabbitMQ and Redis keep data, in the cluster's own
claims. Mailpit's inbox is an `emptyDir`: a restarted pod starts empty,
which is what a development inbox should do.

## Layout

    kind-config.yaml          one node, host 8080 -> node 80
    base/                     stage-neutral manifests: namespace + the four
                              infrastructure pieces + the three services +
                              the migration jobs
    overlays/dev/             the namespace pin and the development Secrets
    overlays/dev/migrations/  the schema Jobs (applied before the services)
    overlays/dev/apps/        the three Deployments (applied last)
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
`bkdash/{auth,notification,gateway,migrate}:local`. Applying one overlay
would create the services at the same moment as the Jobs and let them boot
against a missing schema. The Jobs are deleted before each `up` because a
Job's pod template is immutable and a completed Job would never run again.

## Verifying it by hand

    kubectl -n bkdash get pods
    kubectl -n bkdash get pvc
    kubectl -n bkdash get jobs

    # the eight domain databases of docs/design/01-summary.md
    kubectl -n bkdash exec postgres-0 -- psql -U postgres -lqt

    # the gateway answers its readiness probe
    kubectl -n bkdash port-forward svc/gateway 8081:80
    curl -i http://localhost:8081/health/ready

    # the RabbitMQ UI (login: admin + RABBITMQ_DEFAULT_PASS from the Secret)
    kubectl -n bkdash port-forward svc/rabbitmq 15673:15672

    # the inbox the OTP smoke test reads
    kubectl -n bkdash port-forward svc/mailpit 8025:8025

The bootstrap script runs once, on the first boot of an empty data
directory; on later boots PostgreSQL finds the databases and skips it.

## Not here yet

The Gateway API (GatewayClass, Gateway, HTTPRoute) and Envoy Gateway are
M1.12.2. Resource budgets per stage, replicas, NetworkPolicies and HPAs are
M6.
