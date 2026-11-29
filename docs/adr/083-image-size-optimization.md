# ADR-083: Image size optimization for the service and migrate images

## Status

Accepted

## Context

The image review asked for service images in the 300–400 MB range and the
migration image in the 500–600 MB range, without changing the application,
its dependencies, the Kubernetes manifests or the `node:24-slim` base
family. The starting measurements were 936 MB per service image and 1.48 GB
for the migration image.

The review's proposed root cause — that the services did not share layers —
is not correct. Docker layers are content-addressed: the five service images
already shared the base image and the dependency layer, and only the final
application layer differed. `docker images` prints the sum of the
uncompressed layers, so every service showed roughly the full image size
even though the incremental disk cost of another service was much smaller.
`docker system df -v` showed the old auth image at 936 MB displayed but
686.9 MB unique.

The real payload was inside the layers:

- the old runtime `node_modules` was a 489 MB layer (`/app` was 468 MB).
  `npm ci --omit=dev` still installed Prisma 7's `prisma` optional peer, and
  that tree brought Prisma Studio, the local PGlite database and their
  dependencies: `@prisma` 172 MB, `prisma` 41 MB, `effect` 39 MB,
  `@electric-sql` 26 MB, `typescript` 24 MB, plus React, elkjs, d3 and
  `@types` packages. None of that is used by a running service;
- the old migration image was built `FROM build-base`, so it carried the
  complete development `node_modules` (Nest CLI, test toolchain, all Prisma
  tooling) and measured 1.48 GB. It only runs Prisma's `migrate deploy` and
  the repository's seed.

The constraints are unchanged: one Dockerfile for every service (ADR-007),
`node:24-slim`, `appuser` uid/gid 10001, `/app`, `node main.js`, the
node-fetch `HEALTHCHECK`, port 3000, no application/dependency/manifest
changes, the gateway's `/docs` route, and a migration job that can replay
the committed migrations and seed the bootstrap ADMIN.

ADR-021 is already the gateway API record, and ADR-022 is used twice (image
workflow and inventory schema). This record therefore takes the next free
number, 036, instead of renumbering accepted ADRs.

## Decision

### 1. Keep one Dockerfile and rely on content-addressed layers

The service image is still built with
`docker build --build-arg SERVICE=<name> .`; no separately tagged
`bkdash/base` or `bkdash/deps` image is required. The shared layers are
produced by two small stages, `base-runtime` and `deps-prod`, and every
service image copies them unchanged. `scripts/k8s-up.sh` now passes the
target explicitly (`--target runtime`, `--target migrate`) so the stage
that is built is never ambiguous.

### 2. Install only production dependencies, then prune them

The runtime dependency stage runs:

```text
npm ci --omit=dev --omit=peer --omit=optional
node scripts/prune-node-modules.mjs node_modules --providers=postgresql
```

`--omit=peer` is the size-critical flag: `@prisma/client` declares the
Prisma CLI as an optional peer, and npm installs that peer for a production
build. `--omit=optional` then drops optional native/alternate
implementations the pure-JavaScript runtime does not use. The resulting
tree was verified with `npm ls` and by booting every service image.

The prune script removes only files that are provably not loaded at
runtime:

- source maps, TypeScript declarations and package documentation;
- `test`, `tests`, `__tests__`, `__mocks__`, `docs`, `examples` and
  `example` directories, unless the package manifest references them;
- libphonenumber's alternate builds (`source`, `es6-modern`, `max`,
  `mobile`, `bundle` and the alternate metadata files), but only while the
  repository imports the package root. A repository scan keeps every
  alternate build if any `apps/` or `libs/` source imports a subpath;
- Prisma query compilers: only the fast PostgreSQL ESM compiler and its
  base64 WASM are kept. The generated clients import exactly
  `query_compiler_fast_bg.postgresql.mjs` and
  `query_compiler_fast_bg.postgresql.wasm-base64.mjs`; the raw WASM,
  CommonJS, `small` and non-PostgreSQL variants cannot be reached by this
  ESM runtime. The provider list is a build argument (`DB_PROVIDERS`,
  default `postgresql`) so a future schema can opt in.

Symlinks are never followed or removed, license/notice files are
preserved, and a package manifest is the authority on whether a
development-looking directory is actually a runtime fixture. The
dependency stage bind-mounts `apps/` and `libs/` read-only for the
subpath-import scan only; they are not copied into that stage or into the
image.

### 3. Build a migration image from a minimal, explicitly pruned tree

The `migrate-deps` stage writes a one-line `package.json`, reads the exact
`prisma` and `pg` versions from the repository lockfile, installs only
those two packages, and applies two prunes:

1. `scripts/prune-node-modules.mjs` — the same generic prune as the
   runtime, with `--providers=postgresql`;
2. `scripts/prune-migrate-node-modules.mjs` — removes Prisma Studio's UI
   (React, d3, elkjs), the local `prisma dev` database (PGlite and its
   packages), non-PostgreSQL drivers and `@types`, keeping only what
   `migrate deploy` and `db seed` load.

The keep-list was recorded with `NODE_DEBUG=module` while running both
commands against a real PostgreSQL database. The CLI imports four Studio
data-layer bundles and `@prisma/dev/dist/state.cjs` at startup even for
these two commands, so those files stay. The script refuses to prune an
unexpected Prisma layout (a preflight checks every required file) and
checks the required files again afterwards, so a Prisma upgrade fails the
build instead of producing an image that cannot migrate.

The migrate image is deliberately limited to `migrate deploy` and
`db seed`. It does not support `prisma studio` or `prisma dev`; those
commands need the packages the prune removes.

### 4. Keep the runtime contract exactly as it was

The final stage is still `FROM base-runtime` (`node:24-slim`, `appuser`
uid/gid 10001, `WORKDIR /app`), copies production dependencies and the
compiled application, keeps `EXPOSE 3000`, `CMD ["node", "main.js"]` and
the node-fetch `/health/live` healthcheck. `@nestjs/swagger` and
`swagger-ui-dist` stay because the gateway serves `/docs`; Handlebars stays
because notification templates use it; libphonenumber-js stays because
auth normalizes phone numbers through its root entry.

### 5. Make local image rebuilds explicit and deterministic

`scripts/k8s-up.sh` computes a hash of the Dockerfile, lockfile, package
manifest and both prune scripts, passes it as the `BUILD_INPUTS` build
argument, and the `runtime`/`migrate` stages bake it into the
`org.bkdash.build-inputs` label. An image is rebuilt when it is missing,
when the label does not match the current hash, or when
`K8S_REBUILD_IMAGES=1` is set. A content hash is used instead of a
timestamp because Docker reuses the same image ID when a rebuild produces
identical content, so the image can legitimately look older than the
Dockerfile. After a rebuild the script restarts the application
Deployments so a pod does not keep running the old tag; a Deployment's pod
template still names `:local`. Application source changes still require an
explicit rebuild, as before.

### 6. Leave CI's contract alone

The image workflow builds the default target (the last stage is still
`runtime`) with the same `SERVICE` matrix and the same `build-base` cache
scope. The
`build-base`, `build`, `runtime` and `migrate` stage names are unchanged;
only the internal `deps` stage was renamed to `deps-prod`. CI does not
reference the rename.

## Consequences

### Positive

Measured on the development host (`linux/amd64`, Docker BuildKit):

| Metric | Before | After |
| --- | ---: | ---: |
| Service image, displayed | 936 MB | 392–393 MB |
| Service image, unique disk | 686.9 MB | 89.5–89.7 MB |
| Service image, compressed | 187.2 MiB | 84.8 MiB |
| Runtime `/app` | 468 MB | 52 MB |
| Runtime `node_modules` | 467 MB (24,187 files, 248 top-level packages) | 52 MB (6,219 files, 141 top-level packages) |
| Runtime dependency layer | 489 MB | 53.5 MB |
| Migrate image, displayed | 1.48 GB | 476 MB |
| Migrate image, unique disk | not measured | 115 MB |
| Migrate `node_modules` | full development tree | 107 MB |
| Base image | `node:24-slim` 330 MB | `node:24-slim` 330 MB |

The five service images share eight of their nine layers; only the final
application layer differs. They share 302.8 MB, so adding a service costs
about 90 MB of new disk, not another 393 MB. The migrate image shares the
five base layers and adds its own dependency and application layers.

The main gains are structural, not cosmetic: the runtime no longer ships
Prisma Studio, PGlite, TypeScript, React, d3 or the Nest test toolchain,
and the migrate job no longer ships the complete development tree. The
service target is met at 392–393 MB with the required 330 MB base; the
migrate image is 476 MB, below the requested 500–600 MB range because the
migrate-specific prune removed more than the estimate.

Build caching is unchanged: `build-base` still carries the full `npm ci`
and the compiled `@bkdash/*` libraries, and the shared GHA cache scope in
`images.yml` still makes all but the first matrix leg cheap. Warm local
builds measured about 38 s for a service and about 77 s for the migrate
target on this host.

### Negative

- The prune scripts encode knowledge of Prisma and libphonenumber layouts.
  A dependency upgrade can make them stale. The migrate script's layout
  guard fails the build intentionally; the runtime prune is deliberately
  conservative, but the keep-lists must be reviewed when Prisma changes.
- The migrate image cannot run Prisma Studio or `prisma dev`. That is the
  point of the prune, but anyone debugging migrations in the image needs
  the repository's development tree instead.
- The migrate dependency install pins the two direct versions from the
  lockfile but lets npm resolve their transitive ranges at build time.
  This is weaker than `npm ci`; the layout guard and the real
  `migrate deploy` + `db seed` check are the safety net. Re-run that check
  after every Prisma upgrade.
- Source maps and TypeScript declarations are not present in the runtime
  image. Stack traces still carry line numbers, but production debugging
  cannot map back to TypeScript sources from the container alone.
- The 330 MB `node:24-slim` base remains the floor. Going below it would
  mean changing the base family or dropping Node from the image, both out
  of scope.

### Neutral

- `docker images` is not a disk-usage report. The correct comparisons are
  `docker image inspect -f '{{.Size}}'` (compressed) and
  `docker system df -v` (shared/unique). The documentation now says this,
  so the original "no shared layers" diagnosis is not repeated.
- The migrate stage still runs as root, as it did before; the service
  images run as `appuser`. The migration job only writes through Prisma
  and needs no application user.
- `k8s-up.sh` watches the expensive build inputs (Dockerfile, lockfile,
  package manifests, prune scripts), not application source. This is a
  local-convenience heuristic; `K8S_REBUILD_IMAGES=1` is the escape hatch.

## References

- `Dockerfile` — `base-runtime`, `deps-prod`, `build-base`, `build`,
  `migrate-deps`, `migrate`, `runtime`
- `scripts/prune-node-modules.mjs`,
  `scripts/prune-migrate-node-modules.mjs`
- `scripts/k8s-up.sh` — stale-image detection and explicit targets
- ADR-007 (one Dockerfile and the runtime contract), ADR-022 (GHCR image
  workflow), ADR-002 (generated Prisma client layout)
- `README.md` — Docker Images section

---

**Date**: 2026-11-18
**Participants**: OpenCode agent (implementation), lab owner (approval)
