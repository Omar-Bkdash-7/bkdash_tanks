# ADR-007: Service generation, one Dockerfile for every service and the k8s base (M0.10.1)

## Status

Accepted

## Context

From M1 on, every service is `apps/<name>` under a single workspace: one root
`package.json` (no per-app packages, README "Creating a New Service"),
filesystem-discovered Prisma loops (`scripts/prisma-*.mjs` sweep every
`apps/*` with a schema). The design (docs/tasks/m0.md M0.10.1, 16-libs.md)
prescribes `npm run gen:service -- <name>` scaffolding, ONE repo-root
`Dockerfile` with a `SERVICE` build argument, a non-root runtime
(`node:24-slim`, production dependencies, `HEALTHCHECK` without curl) and a
`deploy/k8s/base/<service>/` triple (deployment, service, kustomization).

The four open implementation questions this ADR records: what the template
of record is, how the emitted ESM output boots as `node main.js`, how the
compiled `@bkdash/*` libraries resolve at runtime when they are tsconfig
path aliases and not npm packages, and what the k8s base contains before
any cluster secrets exist.

## Decisions

### 1. The template of record is the template app: `gen:service` copies from `apps/bkdash`

`scripts/gen-service.mjs` copies an explicit allow-list of files from
`apps/bkdash` — `src/main.ts`, `app.module.ts`, `app.controller.ts` (+ its
unit spec), `app.service.ts`, `src/prisma/{prisma.service,prisma.module}.ts`,
`prisma.config.ts`, `prisma/schema/schema.prisma`, both tsconfigs, and the
two REST tests (`test/app.e2e-spec.ts`, `test/health.int-spec.ts`) — plus
the canonical `prisma/common.prisma`, copied pre-synced. apps/bkdash is
LITERALLY the template app (ADR-002), so the generated service never drifts
from the pattern everything else was built against.

- Only the pieces that NAME the service are substituted:
  `bkdash.prisma.connection` → `<name>.prisma.connection` (the Prisma DI
  token), the schema header comment, and the tsconfig `outDir`s
  (`dist/apps/<name>`, `dist/apps/<name>-spec`). `@bkdash/*` imports are
  shared infrastructure and stay verbatim.
- apps/bkdash's MILESTONE feature tests (outbox, nextDocNo, idempotency int
  specs) are deliberately NOT in the template: a fresh service starts with
  the boot smoke and readiness pair only.
- The generator refuses an invalid name (lowercase letters/digits/dashes,
  letter-start, 2–40 chars — safe as `<NAME>_DATABASE_URL`, an image tag and
  a k8s resource name at once) and refuses to overwrite an existing app.
- A generated service is workspace-ready with ZERO further edits: the
  prisma loops, `oxlint apps libs`, vitest's `**/*.spec.ts` /
  `**/*.int-spec.ts` / `**/*.e2e-spec.ts` and the typecheck all sweep
  `apps/**` by filesystem or glob. Verified: a generated app's controller
  spec joined `npm test` (207 → 208), its health int spec joined
  `test:int` (37 → 40), its e2e joined `test:e2e`, and the prisma loop
  generated and validated its schema — without touching any script.
- **There is no per-service `nest build` project registration**: the
  generator does not edit `nest-cli.json`. `npm run build` stays the
  STATIC gate list (template app + shared libs); a generated service is
  compiled by the Dockerfile's `npx tsc -p apps/<name>/tsconfig.app.json`
  (the same configuration and emission `nest build` would run) and by the
  whole-repo gates (typecheck/lint/tests) that cover it anyway.

### 2. One Dockerfile: `--build-arg SERVICE=<name>` builds any service

```dockerfile
FROM node:24-slim AS deps        → npm ci --omit=dev (the runtime's node_modules)
FROM node:24-slim AS build       → npm ci, COPY the repo,
                                   npm run prisma:generate (ALL services' clients),
                                   npm run build (shared libs),
                                   npx tsc -p apps/$SERVICE/tsconfig.app.json,
                                   assemble /out
FROM node:24-slim AS runtime     → appuser (uid/gid 10001), WORKDIR /app,
                                   COPY node_modules (prod) + /out,
                                   HEALTHCHECK via node fetch, CMD ["node", "main.js"]
```

- **`npm run prisma:generate` runs for every service in the build**, not
  just $SERVICE: the shared lib builds and the template app compile against
  `apps/bkdash/src/generated/client` too (the M0.10.1 pilot exposed this —
  a single-service generate leaves the template app unresolvable at its tsc
  step). Generated clients are gitignored (ADR-002) and always regenerated
  in-image; `.dockerignore` excludes `apps/*/src/generated` so host state
  cannot leak.
- `npm run build` in the builder compiles the SHARED LIBS (whose dists the
  assembly consumes); the service itself compiles after it, using its own
  tsconfig (outDir `dist/apps/<name>`, ESM, nodenext — the exact emission
  the repo builds produce for apps to date).

### 3. ESM boot: the minimal `package.json { type: "module" }` route

tsc emits ESM JavaScript as `.js` (module nodenext). A bare `node main.js`
would parse it as CommonJS; the design's two options (emit `.mjs` — no
dedicated emission knob for a multi-project monorepo — or ship a minimal
`package.json` marking the output ESM) resolve to the file:

- `/out/package.json` = `{ name: bkdash-<svc>, type: "module", private: true }`
  — `.js` output everywhere under `/app` is ES modules, and
  `CMD ["node", "main.js"]` boots the service directly.
- The generated Prisma client needs no special case: `prisma-client` emits
  TS sources under `src/generated/`, the service build compiles them in, so
  the runtime tree ships compiled client code importing only the prod
  `@prisma/*` packages (the query-compiler WASM ships inside
  `@prisma/client/runtime` — a production dependency).

### 4. `@bkdash/*` at runtime: materialized into `node_modules` as plain packages

The libs are tsconfig path aliases to SOURCE (`./libs/<lib>/src/index.ts`),
not publishable packages — the emitted `import '@bkdash/common'` has
nothing to resolve against until they exist. The builder stage materializes
the runtime closure deterministically:

```dockerfile
for lib in $(ls dist/libs); do
  cp -R dist/libs/$lib/libs/$lib/src/.*  /out/node_modules/@bkdash/$lib/
  echo {"name":"@bkdash/$lib","type":"module","main":"index.js"} > …/$lib/package.json
done
```

- The list is DISCOVERED from `dist/libs` — a new shared lib needs no
  Dockerfile edit (only-unused libraries are harmless: node loads a stub
  package only when an application actually imports it).
- The per-lib emitted path (`dist/libs/<lib>/<lib>/src/`) is the rootDir
  artifact of cross-lib source compilation (every lib's tsconfig emits its
  path-alias dependency sources beside its own); the materialization takes
  exactly the lib's OWN subtree, which always contains its emitted
  `index.js`, so the copy is stable whatever the nesting.
- node loads bare imports walking up from the entry file to the nearest
  `node_modules` — `/app/node_modules` — so no bundler, no `NODE_PATH`,
  no symlink gymnastics: prod node_modules (from `npm ci --omit=dev`) plus
  the materialized `@bkdash/*` dirs are the WHOLE runtime dependency story.

### 5. Runtime contract: non-root, node-fetch healthcheck

- `appuser` (system user, uid/gid 10001, no home, `/usr/sbin/nologin`)
  created in the runtime stage; `USER appuser` makes the process non-root —
  verified (`docker inspect` User=appuser; `docker exec … id` →
  uid=10001(appuser)).
- `HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+(PORT??3000)+'/health/live')…"`
  — node:24-slim carries no curl; node's own `fetch` (global since 21) is
  the probe, exit 0 on 2xx/`r.ok`, 1 otherwise. Docker reports
  `State.Health.Status=healthy` from the first interval.
- `EXPOSE 3000`, `PORT` env (the app's validated config default), and the
  boot fails fast without `BASE_CURRENCY`/`SECONDARY_CURRENCY`/
  `FACTORY_TIMEZONE` (16-libs validated config) — deployment config stays
  deployment's concern; the image embeds none.

### 6. The k8s base triple: applicable defaults, secrets out of repo

`deploy/k8s/base/<name>/{deployment.yaml,service.yaml,kustomization.yaml}`
lands with the generated app:

- Labels follow the standard app metadata
  (`app.kubernetes.io/name: <name>`, `app.kubernetes.io/part-of: bkdash`);
  the Service is ClusterIP, port 80 → named port `http` (containerPort
  3000) so overlays never touch target port numbers.
- Probes from day one: `/health/live` for both the startupProbe (12 × 5 s)
  and the livenessProbe (15 s); `/health/ready` for readiness (15 s) — the
  base readiness is trivially green (no indicators registered by default,
  16-libs) and becomes stateful the moment a service wires its own.
- Business constants (`BASE_CURRENCY`/`SECONDARY_CURRENCY`/`FACTORY_TIMEZONE`/
  `LOG_LEVEL`/`PORT`) are IN the base deployment (they are repo-wide
  constants — SYP/USD/Asia/Damascus, the values the kit already uses), so
  `kustomize build deploy/k8s/base/<name>` renders runnable pods.
- `DATABASE_URL` is `optional: true` from a secret named `<name>-db` — the
  non-secret placeholder for real wiring: a generated app boots WITHOUT the
  database (the base AppModule imports no PrismaModule; the generated
  client connects only once a service adds DB access), and per-environment
  secrets are M6/M1 overlay work, never repo state.
- `kustomization.yaml` carries the `images:` transformer
  (`bkdash/<name>:latest`) so overlays retag without editing YAML —
  verified with `kubectl kustomize` against the generated pilot.

## Consequences

- Scaffolding a service is one command and everything else follows; the
  repo's own loops pick the new app up without changes (verified).
- The Docker/runtime story now applies to EVERY app — at and after M1 the
  service images differ only by `--build-arg SERVICE=…`.
- The two "same emission" artifacts we live with (nested dist paths per
  tsconfig outDir/rootDir; libs emitted inside an app's own dist as part of
  its program) are now CONSUMED DELIBERATELY by the assembly instead of
  being fixed emit-side; if the dist layout is ever cleaned up, the
  Dockerfile's two COPY paths and the materialization loop are the only
  places to touch.
- The EC added a couple of image-build minutes (npm ci ×2, full monorepo
  build): acceptable for the correctness clarity; multi-stage caching
  (pnpm-style layer reuse) is available later if release frequency demands.
- `kubectl kustomize deploy/k8s/base/<name>` renders; overlays missing —
  an M6 concern by design.

## References

- `docs/tasks/m0.md` (M0.10.1 scope), `docs/tasks/m0.10.1-verification.md`
  (the generated pilot + docker + kustomize evidence)
- `docs/design/16-libs.md` — scripts row (`gen:service`), validated config,
  health endpoints
- `docs/adr/002-*` — the template app, the generated-client layout, the
  per-service Prisma pattern
- `README.md` "Creating a New Service" — the documented workflow this
  generator makes real

---

**Date**: 2026-11-08
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
