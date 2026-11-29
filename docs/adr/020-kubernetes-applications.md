# ADR-020: The applications on kind — Deployments, Services, migration Jobs (M1.12.1)

## Status

Accepted

## Context

M1.12.1 (docs/tasks/m1.md) is the second cluster task and the one that makes
the cluster useful:

> - Deployment and Service for auth, notification and gateway with probes,
>   requests and limits, and a securityContext.
> - A migration Job per service that runs before rollout.
> - Load images into kind (`kind load docker-image`); inject the JWT private
>   key from a development Secret.
>
> Verify: all pods Ready; migration Jobs completed; `kubectl port-forward` to
> the gateway answers `/health/ready`.
>
> Design: none.

What exists already: `deploy/k8s/base/{auth,gateway,notification}/`
(generated in M0.10.1: Deployment + Service with probes and a modest budget,
but a *database-less* skeleton — `DATABASE_URL` from a Secret named
`<service>-db` that does not exist), the infrastructure layer of M1.11
(`namespace`, PostgreSQL, Redis, RabbitMQ, Mailpit, the two Secrets
`bkdash-db` and `bkdash-infra`), the application images of M1.10
(`bkdash/<service>:local` from the repository Dockerfile, plus
`bkdash/migrate:local`), and the wiring knowledge in
`deploy/compose/docker-compose.yml` (which environment variables each service
actually reads).

## Decisions

### 1. The wiring lives in the generated base Deployments

The generated Deployments are the shape of the service in a cluster (probes,
budgets, ports). What they lacked was the environment. Adding it there — and
not in a large overlay patch — keeps one readable file per service, and the
base stays credential-free: it *names* the three Secrets
(`bkdash-db`, `bkdash-infra`, `bkdash-auth`) and contains no value. The dev
overlay supplies them, which is the rule ADR-019 §2 set.

The overlay keeps only what a stage chooses: which image tag is loaded, and
which credentials exist.

### 2. Composite URLs are built with `$(VAR)` expansion, not stored

`DATABASE_URL`, `AUTH_REDIS_URL`, `AUTH_RABBITMQ_URL` and their siblings are
assembled from the individual keys above them in the same `env` list:

```yaml
- name: AUTH_DB_USER
  valueFrom: { secretKeyRef: { name: bkdash-db, key: AUTH_DB_USER } }
- name: DATABASE_URL
  value: "postgresql://$(AUTH_DB_USER):$(AUTH_DB_PASSWORD)@postgres:5432/$(AUTH_DB_NAME)"
```

The alternative — a second Secret holding ready-made URLs — duplicates every
credential and lets the two copies drift. Kubernetes expands `$(VAR)` from
variables declared earlier in the same container, so the ordering above is
load-bearing and is commented as such. The service names are the cluster's:
`postgres`, `redis`, `rabbitmq`, `mailpit` (the same names compose gives the
containers).

### 3. The signing key and the pepper get their own Secret, `bkdash-auth`

`bkdash-db` and `bkdash-infra` belong to the infrastructure; the JWT pair and
the OTP pepper belong to the application layer. Three Secrets, each owned by
the thing that reads it:

- `bkdash-db` — PostgreSQL (superuser + the eight triples);
- `bkdash-infra` — Redis and RabbitMQ (now including `RABBITMQ_DEFAULT_USER`,
  which compose defaults to `admin` and this layer needs as a value);
- `bkdash-auth` — `AUTH_OTP_PEPPER`, `AUTH_JWT_PRIVATE_KEY`,
  `AUTH_JWT_PUBLIC_KEY` (Base64 of the PEMs, exactly what the config loader
  already expects).

The **private** key is read by `auth` only. The gateway receives the same
`AUTH_JWT_PUBLIC_KEY` under `GATEWAY_JWT_PUBLIC_KEY`, which is the M1.7 rule
(the gateway verifies locally, it never holds the signing key) expressed as
an env wiring instead of prose.

The committed `secrets.example.yaml` carries a development-only RSA pair, the
same posture as the `bkdash_dev_*` passwords: obviously development, never
production, and the file the cluster reads is gitignored. `k8s:up` regenerates
`secrets.yaml` from the example when the copy predates the `bkdash-auth`
Secret, so an older cluster file does not silently miss the new keys.

### 4. One migration Job per service that owns a schema, applied before the apps

`migrate-auth` and `migrate-notification` run the `migrate` stage of the
Dockerfile with the repository's own loop script — the same command compose
runs (`node scripts/prisma-loop.mjs migrate-deploy <service>`). The gateway has
no database (M1.7), so it has no migration; inventing one would be a third Job
that migrates nothing.

Ordering is not left to the scheduler: the migration Jobs live in their own
kustomization (`overlays/dev/migrations`), `k8s:up` applies them, waits for
`condition=complete`, and only then applies `overlays/dev/apps`. Applying a
single overlay would create the Deployments at the same moment as the Jobs and
rely on the services surviving a missing table — the pods would come up, fail
their readiness for a while, and the "completed before rollout" requirement
would be a comment rather than a fact.

Because a Job's pod template is immutable, `k8s:up` deletes the two Jobs
(`--ignore-not-found`) before re-applying: every `up` re-runs the migrations,
which is what a development cluster wants. `ttlSecondsAfterFinished: 3600`
keeps the finished pods around long enough for `kubectl logs` and then lets
the cluster forget them.

### 5. Images are built locally and loaded, never pulled

`bkdash/<service>:local` and `bkdash/migrate:local` are what compose already
builds (M1.10). `k8s:up` builds any of the four that is missing, then runs
`kind load docker-image` for each, and only then applies the manifests. The
overlays pin `:local`, and `imagePullPolicy: IfNotPresent` means the node
never asks a registry for something the load step just placed there.

Building only what is missing keeps the common path (`up` on a machine that
already has the images) fast; rebuilding on every `up` would make a cluster
boot take as long as a compose build for no benefit.

### 6. Hardening: non-root, read-only root filesystem, no capabilities

Every application pod runs as the image's own `appuser` (uid/gid 10001),
`readOnlyRootFilesystem: true` with an `emptyDir` at `/tmp`,
`allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]` and the
`RuntimeDefault` seccomp profile. Probes, requests and limits stay as the
generator wrote them (M6 tunes them per stage).

The migration Jobs are the one exception: the `migrate` stage of the image is
a build stage and has no `appuser`, so it runs as its default user. It keeps
the rest of the hardening — it is a one-shot job with no Service, and adding a
user to the image is a change to the image contract (ADR-007) that this task
does not need.

### 7. `k8s:up` grows the application stages; `k8s:down` is unchanged

The script now does, in order: generate/refresh the Secrets, create the
cluster if needed, apply the infrastructure overlay, build and load the four
images, apply the migration kustomization, wait for the Jobs, apply the
application kustomization, wait for the three rollouts, and print the
port-forward for the gateway. Its exit code still means "the milestone's
verify item holds".

`k8s:down` still deletes the cluster only; the images stay in Docker, which is
the right granularity — they are shared with compose.

## Consequences

- `npm run k8s:up` is the whole task's verify item: it returns 0 only when
  both Jobs completed and all three Deployments are Ready.
- `kubectl port-forward svc/gateway 8080:80` reaches `/health/ready`; in
  M1.12.2 the Gateway API takes over the same address on node port 80, and
  `scripts/smoke-m1.sh` needs no change.
- The compose stack and the cluster now read the same environment-variable
  contract; a variable added to one without the other shows up as a boot
  failure, not as a silent difference.
- Known trade-offs: the migrate Job runs as root (documented above); the JWT
  pair in `secrets.example.yaml` is a development key and must never be used
  outside this cluster; and a `k8s:up` after a code change re-runs the
  migrations, which also means a failed migration blocks the rollout by
  design.
