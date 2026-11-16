# Kubernetes (kind) — supporting infrastructure

The local platform of docs/tasks/m1.md. Compose remains the fast loop for
the services; kind is where the same pieces run as they will in a cluster.

    npm run k8s:up      # create the cluster if needed, apply, wait for Ready
    npm run k8s:down    # delete the kind cluster

The kind node publishes host port 8080, the same port the compose `apps`
profile publishes for the gateway (M1.10). Only one can hold it: stop the
compose gateway before `k8s:up` (`docker stop bkdash-gateway`, or
`docker compose --profile apps down`). The script checks the port and names
the container in the way instead of failing inside kind.

## What comes up

| Piece | Shape | Address inside the cluster |
| --- | --- | --- |
| PostgreSQL 18 | StatefulSet, 2Gi claim, init ConfigMap | `postgres:5432` |
| Redis 8 | StatefulSet, 1Gi claim, `appendonly` | `redis:6379` |
| RabbitMQ 4.3 | StatefulSet, 1Gi claim, management on | `rabbitmq:5672`, `rabbitmq:15672` |
| Mailpit v1.33.1 | Deployment, ephemeral inbox | `mailpit:1025`, `mailpit:8025` |

Everything lives in the `bkdash` namespace. The kind node maps host port
8080 to its port 80 (`kind-config.yaml`), which is the address the Gateway
API of M1.12.2 will serve on.

Only PostgreSQL, RabbitMQ and Redis keep data, in the cluster's own
claims. Mailpit's inbox is an `emptyDir`: a restarted pod starts empty,
which is what a development inbox should do.

## Layout

    kind-config.yaml          one node, host 8080 -> node 80
    base/                     stage-neutral manifests (namespace + the four pieces)
    overlays/dev/             the namespace pin and the two development Secrets
    overlays/dev/secrets.example.yaml   the values the overlay reads (versioned)
    overlays/dev/secrets.yaml           the generated copy (gitignored)

The base never contains a credential: PostgreSQL reads its eight
`<SERVICE>_DB_NAME` / `_USER` / `_PASSWORD` triples and the superuser
password from the `bkdash-db` Secret, Redis and RabbitMQ read
`bkdash-infra`. `npm run k8s:up` copies the example to `secrets.yaml` on
first use; edit that copy for different passwords.

## Verifying it by hand

    kubectl -n bkdash get pods
    kubectl -n bkdash get pvc

    # the eight domain databases of docs/design/01-summary.md
    kubectl -n bkdash exec postgres-0 -- psql -U postgres -lqt

    # the RabbitMQ UI (login: admin + RABBITMQ_DEFAULT_PASS from the Secret)
    kubectl -n bkdash port-forward svc/rabbitmq 15672:15672
    curl -u admin:<password> http://localhost:15672/api/overview

    # the inbox the OTP smoke test reads
    kubectl -n bkdash port-forward svc/mailpit 8025:8025

The bootstrap script runs once, on the first boot of an empty data
directory; on later boots PostgreSQL finds the databases and skips it.

## Not here yet

The applications (Deployment, Service, migration Job, JWT Secret) are
M1.12.1; the Gateway API is M1.12.2. Resource budgets, replicas,
NetworkPolicies and HPAs are M6.
