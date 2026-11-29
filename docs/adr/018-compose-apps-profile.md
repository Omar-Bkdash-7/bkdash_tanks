# ADR-018: The applications inside Compose — the `apps` profile, a one-shot migration job and a curl-only smoke walk (M1.10)

## Status

Accepted

## Context

M1.10 (docs/tasks/m1.md) closes the M1 loop:

> - An `apps` profile in Compose that runs the three services from their
>   images, applying migrations before start.
> - `scripts/smoke-m1.sh` runs the full login flow with curl.
>
> Verify: `docker compose --profile apps up -d` then `scripts/smoke-m1.sh`
> exits successfully. Design: none.

Until now the compose stack was infrastructure only (Postgres 5434,
RabbitMQ 5672/15672, Redis 6380, Mailpit 1025/8025) and the services ran
from the host with `npm run start:dev`. The task asks for the real thing:
the services from their images, one command, and a script that proves the
M1 flow over HTTP. The design files say nothing about this task ("Design:
none") — the constraints come from the Dockerfile of M0.10.1, the design's
"no `latest` image tags / no secrets in the repo" rules (docs/tasks/
00-conventions.md, ADR-007) and the M1.4–M1.9 config loaders.

## Decisions

### 1. One Dockerfile, three `SERVICE` build arguments, the `apps` profile

`auth`, `notification` and `gateway` build from the existing repository
Dockerfile with `SERVICE=<name>`; images are `bkdash/<name>:local` (a
local tag, not `latest` — the steering rule applies). The services are in
the `apps` profile, so `docker compose up -d` keeps starting ONLY the
infrastructure: a developer who wants the old workflow loses nothing, and
`--profile apps` is the explicit opt-in the task names.

Only the gateway publishes a port (`GATEWAY_PORT`, default 8080 → the
container's 3000). auth and notification stay on the compose network and
are reached by container name — publishing them would widen the dev
surface for no benefit.

### 2. The migrations run as a one-shot job built from a NEW `migrate` stage

Prisma's CLI is a devDependency: the runtime image (`npm ci --omit=dev`)
cannot apply migrations, and shipping `prisma` into production just for
that would grow the runtime image for a job that runs once. The Dockerfile
therefore splits its build into:

- `build-base` — full `npm ci`, `prisma:generate`, and the shared
  libraries compiled with the repository TypeScript configuration directly
  (`npx tsc -p libs/<lib>/tsconfig.lib.json`). Both the service images and
  the job start here.
- `build` — `ARG SERVICE`, the service's own compile, and the `/out`
  assembly. The runtime image is unchanged.
- `migrate` — `FROM build-base`, so it carries the CLI, the committed
  migrations and the repository's own `scripts/prisma-loop.mjs`.

The compose service `apps-migrate` runs
`node scripts/prisma-loop.mjs migrate-deploy auth notification` with the
`<SVC>_DATABASE_URL` variables the loop maps onto `DATABASE_URL`, and
`auth`/`notification` declare `depends_on: apps-migrate:
service_completed_successfully`. A fresh volume therefore never serves a
query against a missing schema, and `up` is idempotent: the job replays
the committed migrations, finds nothing pending, exits 0, and the apps
start.

### 2b. The libraries are compiled with `tsc`, not `nest build`

The first `up` of this task crash-looped auth and notification with
`ERR_MODULE_NOT_FOUND: /app/node_modules/messaging/src/index.js`. The Nest
CLI's `tsconfig-paths` hook (inside `npm run build`) rewrites
`@bkdash/<lib>` imports into specifiers relative to the SOURCE tree
(`../../contracts/src/index.js`), while the service itself is compiled by
plain `tsc`, which keeps the aliases, and the runtime materializes the
libraries as flat `node_modules/@bkdash/<lib>` packages — the emitted
relative path resolved to a directory that does not exist in the image.
The M0.10.1 pilot never noticed because no library it used imported
another library.

The fix is one instruction in `build-base`: compile the libraries with
`npx tsc -p libs/<lib>/tsconfig.lib.json`, exactly as the services are
compiled, so every specifier stays `@bkdash/<lib>` and ADR-007's runtime
layout holds. The alternative — mirroring the source tree in the image and
changing the entry point — was rejected: it would break the documented
`node main.js` contract for the sake of a build quirk.

Trade-offs, accepted: the `migrate` image carries the whole build tree
(sources + dev node_modules) and is large — it is a dev/CI convenience,
not something that ships; and migrations are applied by a job rather than
by each replica's entrypoint, which is the shape Kubernetes will need too
(M1.12.1's migration Job), so the compose job is a rehearsal of it rather
than a throwaway.

### 3. The environment is explicit, and a missing secret fails `up`

Every service receives the base configuration the shared loaders validate
(`PORT`, `LOG_LEVEL`, `BASE_CURRENCY`, `SECONDARY_CURRENCY`,
`FACTORY_TIMEZONE`) plus its own runtime. Two naming details come from
existing code and are honoured rather than "fixed":

- `auth` gets `DATABASE_URL` because `PrismaModule.forRoot()` reads it when
  no explicit url is passed; the MIGRATION job gets `AUTH_DATABASE_URL`,
  the name `scripts/prisma-loop.mjs` maps. Both point at the same database.
- `notification` gets only `NOTIFICATION_DATABASE_URL`: its module passes
  the validated value to Prisma directly.

The JWT pair, the OTP pepper and the database URLs use compose's required
interpolation (`${VAR:?message}`): a missing value fails `docker compose
up` with the variable's name instead of booting a service that cannot mint
a token or hash a code. That is the same fail-fast stance as the loaders,
lifted to the orchestration layer where the value is actually missing.

### 4. Dev secrets live in `deploy/compose/.env`, base64 in one line

The JWT key pair and the pepper are generated once per machine
(`openssl genrsa` / `base64 -w0`, documented in `.env.example`) and stored
in `deploy/compose/.env`, which is gitignored — the same rule as the root
`.env`. Base64 is not a new convention: `loadTokenConfig` and
`loadGatewayAuthConfig` already accept a base64-wrapped PEM precisely
because a Secret arrives as one env value, so the compose wiring uses the
production shape. The gateway receives the PUBLIC half only.

`.env.example` documents the commands and never contains a real key. In
the cluster these come from a Secret (M1.11/M1.12.1).

### 5. Startup order follows real health, not start order

`depends_on` uses `condition: service_healthy` against the healthchecks
that already exist (the infrastructure's own, and the image's
`/health/live` probe), and `service_completed_successfully` for the job.
The gateway waits for auth AND notification: an OTP that no consumer
delivers would make the smoke script fail on a timeout, so the stack
refuses to look ready before the mail path is. `restart: unless-stopped`
on the apps means a crashed service comes back; the migration job is
deliberately `restart: "no"` — a failing migration must stay failed and
visible, not loop.

### 6. The smoke script is bash + curl, asserts statuses, and uses a unique identity per run

`scripts/smoke-m1.sh` walks the M1 verify item against the RUNNING stack:
`/health/ready` (bounded wait) → register → OTP request → the code read
from the Mailpit API → verify → `/me` → refresh (asserting the refresh
token actually rotated) → logout → a refresh that MUST answer 401.

- **No jq.** It is not installed on this host and inventing a dependency
  for a smoke script is a bad trade; the gateway's bodies are its own flat
  JSON, so a grep pair reads the strings out. `MAILPIT_URL`/`GATEWAY_URL`
  are overridable for other ports or a remote stack.
- **A unique email and phone per run** (`smoke-<epoch>@example.com`,
  `+96477<8 digits>`): M1.8's per-email/per-phone dampers would otherwise
  make the second run of the script fail — a flake nobody would thank us
  for.
- **Every step asserts its status and body**; the script exits non-zero on
  the first surprise, so `scripts/smoke-m1.sh && ...` stays honest and
  M1.12.2 can reuse it unchanged against the Kubernetes address.

Trade-off: the script depends on the intentional response vocabulary
(201/202/401) and on Mailpit's search API — both are ours and both are
pinned by the versioned image tag.

### 7. What this is NOT

No resource limits, no replicas, no TLS, no image registry: compose is
the local boot path, and the Kubernetes shape arrives in M1.11/M1.12
(base manifests, migration Job, Gateway API). The compose file stays a
development artefact and the README says so.

## Consequences

- `docker compose --profile apps up -d` brings up the infrastructure, the
  migration job, then the three services; only 8080 is published.
- The M1 acceptance is executable end-to-end without the host's node
  toolchain: the script talks HTTP, and the code really travels
  auth → ephemeral command → notification → SMTP → Mailpit and back.
- The `build-base` split is a prerequisite the migration Job of M1.12.1
  reuses; the runtime image is byte-for-byte the same shape as M0.10.1's.
- Known trade-offs: the `migrate` image is large; the compose stack keeps
  state in named volumes, so a smoke run accumulates users (each with a
  unique identity — harmless, and `infra:reset` clears it); the services
  log to stdout in the `info` level by default.
- No new npm dependencies and no source changes: M1.10 touches the
  Dockerfile, the compose file and its env template, the compose README
  and one new shell script.
