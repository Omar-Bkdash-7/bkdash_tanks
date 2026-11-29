# ADR-008: The pull-request CI workflow (M0.10.2)

## Status

Accepted

## Context

docs/tasks/m0.md M0.10.2 asks for `.github/workflows/ci.yml` triggered on
pull requests: Node 24 with the npm cache, `npm ci`,
`prisma:generate`, `lint`, `typecheck`, `test` (unit), `test:int`
(Testcontainers — Docker is available on GitHub runners), `build`,
`prisma:validate`, and prescribes the split of the unit and integration
suites. The open choices this ADR records: runner and versioning sources,
one job vs a matrix, step ordering, and what CI deliberately does NOT run.

## Decisions

### 1. One job, the repository's own script gate, in order

A single `verify` job runs the eight scripts exactly as the task lists them
(`npm ci` → `prisma:generate` → `lint` → `typecheck` → `test` → `test:int`
→ `build` → `prisma:validate`). No matrix/parallel splitting until the
feedback loop demands it: every gate is seconds except the integration
suite, and a sequential job keeps the gate order legible and the failure
attribution unambiguous. `timeout-minutes: 20` bounds a wedged run.

### 2. Version and cache sources

- Node comes from `.nvmrc` (`node-version-file`) — ONE source of truth for
  the version across local dev, CI and the Docker runtime stage.
- `actions/setup-node` with `cache: npm` (keyed on `package-lock.json`),
  `npm ci` for the exact, frozen install.
- `permissions: contents: read` (least privilege; nothing in this workflow
  writes back to the repo).
- `concurrency` cancels a superseded run on the same ref.

### 3. `prisma:generate` before every type-dependent step

The generated Prisma clients are gitignored provisioning artifacts
(ADR-002). The typecheck and the integration suite both import generated
output (`apps/<svc>/prisma.service.ts` imports the client), so CI regenerates
right after `npm ci` — the same provisioning the Docker builder does.

### 4. Runner: `ubuntu-latest`, no service containers

Testcontainers provisions real Postgres/Redis/RabbitMQ from pinned public
tags (`postgres:18-alpine`, `redis:8-alpine`,
`rabbitmq:4.3-management-alpine`), exactly as local runs do. The workflow
therefore needs no `services:` block and no credentials — Docker itself is
the only requirement, which GitHub ubuntu runners satisfy.

### 5. The unit/integration split is pre-existing configuration, not new glue

The split the task prescribes already lives in the vitest configs since the
test-tooling milestone: `vitest.config.ts` (unit `**/*.spec.ts`) explicitly
excludes `**/*.int-spec.ts` and `**/*.e2e-spec.ts`, and
`vitest.config.int.ts` includes only `**/*.int-spec.ts` with Testcontainers
timeouts. CI consumes that split via `npm test` / `npm run test:int` — no
additional flags, tags or file renames needed.

### 6. `test:e2e` stays OUT of CI for now

The 16-libs scripts row (the design of record for CI) lists lint, typecheck,
test (unit), test:int and build — not the e2e smoke. The boot smoke remains
a local gate until a milestone moves it into CI; keeping CI exactly at the
design's scripts keeps the workflow diff-literal to the task text.

## Consequences

- Every pull request runs the whole script gate without any repo-side state
  (generated clients, containers or env vars pre-installed).
- A failing unit, integration, build or schema step reds the check set of
  the PR as a whole (verified in the PR: green run, deliberately failing
  test → red, revert → green — see the M0.10.2 verification doc).
- Costs today: one ubuntu job per PR (~x minutes mostly from `npm ci` and
  container image pulls; the npm cache and runner image caching trim it
  after the first run). Splitting into parallel jobs is the obvious next
  lever if M1's matrix grows.

## References

- `docs/tasks/m0.md` (M0.10.2 scope), `docs/tasks/m0.10.2-verification.md`
- `docs/design/16-libs.md` (scripts row), `.nvmrc`, `vitest.config.ts` /
  `vitest.config.int.ts`, ADR-002 (gitignored generated clients)

---

**Date**: 2026-11-08
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
