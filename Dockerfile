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
# build — compile the whole monorepo, then the SERVICE, then assemble
# ---------------------------------------------------------------------------
FROM node:24-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
# The rest of the sources (apps, libs, prisma schemas, scripts); node_modules
# and dist are handled above/by the parts that exist.
COPY . .
ARG SERVICE

# The generated Prisma clients must exist before anything compiles: every
# service the repo has gets its client (per-service output at
# apps/<SERVICE>/src/generated; ADR-002) — the repository's own loop script.
RUN npm run prisma:generate

# The shared libraries compile first (their dist is what the runtime image
# materializes into node_modules), then the service compiles with the
# repository typescript configuration (same emission as `nest build`).
RUN npm run build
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
