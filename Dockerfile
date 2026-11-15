# One build for every service there is or will be. The SERVICE build
# argument names an apps/<SERVICE> skeleton (npm run gen:service -- <name>);
# the same image pipeline then applies to every service (docs/tasks/m0.md
# M0.10.1, docs/design/16-libs.md).
#
#   docker build --build-arg SERVICE=<name> -t bkdash/<name> .
#
# Output contract (checked in verification): the container runs as the
# non-root user `appuser`, the entry is `node main.js` (ESM — the emitted
# output is ESM JavaScript, a minimal package.json marks it), the only
# runtime deps are the production dependencies plus the compiled @bkdash/*
# libraries materialized into node_modules, and the HEALTHCHECK speaks to
# /health/live purely with node's own fetch (node:24-slim carries no curl).

ARG SERVICE

# ---------------------------------------------------------------------------
# deps — production-only node_modules for the runtime image
# ---------------------------------------------------------------------------
FROM node:24-slim AS deps
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# build-base — the monorepo compiled as far as the shared libraries: full
# node_modules, the generated Prisma clients and dist/libs. The service image
# and the migration job both start from here.
# ---------------------------------------------------------------------------
FROM node:24-slim AS build-base
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
# The rest of the sources (apps, libs, prisma schemas, scripts); node_modules
# and dist are handled above/by the parts that exist.
COPY . .

# The generated Prisma clients must exist before anything compiles: every
# service the repo has gets its client (per-service output at
# apps/<SERVICE>/src/generated; ADR-002) — the repository's own loop script.
RUN npm run prisma:generate

# The shared libraries compile first (their dist is what the runtime image
# materializes into node_modules) — with the repository TypeScript
# configuration directly, NOT `nest build`: the Nest CLI's tsconfig-paths
# hook rewrites `@bkdash/*` into source-relative specifiers
# (`../../contracts/src/index.js`), which only resolve in the source tree.
# Plain tsc keeps the aliases, which is exactly what the runtime layout of
# ADR-007 assumes (`node_modules/@bkdash/<lib>` packages).
RUN for lib in $(ls libs); do npx tsc -p "libs/$lib/tsconfig.lib.json" || exit 1; done

# ---------------------------------------------------------------------------
# build — the SERVICE compiles with the repository typescript configuration
# (same emission as `nest build`), then the runtime tree is assembled
# ---------------------------------------------------------------------------
FROM build-base AS build
ARG SERVICE
RUN npx tsc -p "apps/$SERVICE/tsconfig.app.json"

# Assemble the runtime tree:
#   /out/*                       the service's compiled src (main.js at top;
#                                the compiled generated Prisma client is part
#                                of src/, prisma-client emits TS sources and
#                                the service build processes them)
#   /out/node_modules/@bkdash/*  the compiled libraries become plain package
#                                dirs so `import '@bkdash/…'` resolves at
#                                runtime (they are path-alias sources, not
#                                npm packages)
RUN mkdir -p /out/node_modules/@bkdash \
    && cp -R "dist/apps/$SERVICE/apps/$SERVICE/src/." /out/ \
    && for lib in $(ls dist/libs); do \
         mkdir -p "/out/node_modules/@bkdash/$lib" \
         && cp -R "dist/libs/$lib/libs/$lib/src/." "/out/node_modules/@bkdash/$lib/" \
         && node -e "\
            require('fs').writeFileSync('/out/node_modules/@bkdash/$lib/package.json', \
            JSON.stringify({ name: '@bkdash/$lib', type: 'module', main: 'index.js' }))"; \
       done \
    && node -e "require('fs').writeFileSync('/out/package.json', \
        JSON.stringify({ name: 'bkdash-$SERVICE', type: 'module', private: true }))"

# ---------------------------------------------------------------------------
# migrate — the one-shot schema job (M1.10). Prisma's CLI is a devDependency,
# so the slim runtime image cannot apply migrations; this stage keeps the
# build tree — CLI, the committed migrations and the repo's own loop script —
# and compose runs it to completion before a service starts:
#   node scripts/prisma-loop.mjs migrate-deploy auth notification
# ---------------------------------------------------------------------------
FROM build-base AS migrate
CMD ["node", "scripts/prisma-loop.mjs", "migrate-deploy"]

# ---------------------------------------------------------------------------
# runtime — node:24-slim, production dependencies only, /health/live by node
# ---------------------------------------------------------------------------
FROM node:24-slim AS runtime

RUN groupadd --system --gid 10001 appuser \
    && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent \
       --no-create-home --shell /usr/sbin/nologin appuser

WORKDIR /app
COPY --from=deps /build/node_modules /app/node_modules
COPY --from=build /out/ /app/

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:' + String(process.env.PORT ?? 3000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

USER appuser
EXPOSE 3000
CMD ["node", "main.js"]
