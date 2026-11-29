# ADR-003: libs/common Runtime Contracts and libs/testing (M0.5)

## Status

Accepted

> ADR-002 is intentionally reserved for M0.6 (the Prisma pattern record), per
> `docs/tasks/m0.md` task order.

## Context

M0.5 introduces the shared runtime library `@bkdash/common` and the test
infrastructure library `@bkdash/testing` (design: `docs/design/16-libs.md`).
During implementation, several realistic API/behavior choices had to be settled.

## Decisions

### 1. Configuration: zod schema validated at boot, fail-fast before Nest

`main.ts` calls `loadConfig()` (zod) and `createLogger()` **before** the Nest
application exists; `AppModule.forRoot({ config, logger })` receives an
already-validated `AppConfig` instead of re-reading process.env.

Consequences:

- Invalid `BASE_CURRENCY`, `SECONDARY_CURRENCY` or `FACTORY_TIMEZONE` abort the
  process with a precise startup error — no half-booted app.
- Currency values are normalized (lowercase input accepted, stored uppercase);
  the timezone must be a valid IANA zone (validated by `Intl.DateTimeFormat`).
- Unit tests validate the schema directly without Nest.

### 2. Logging: pino with `formatters.log`-based deep redaction

Sensitive keys (`otp`, `authorization`, `token`, `password`, `hash`, `secret`,
case-insensitive) must never appear at **any** nesting depth
(logs may carry headers, nested payloads, arrays).

- Recursion in `formatters.log` (the last hook before serialization) redacts the
  fully merged record — objects and arrays, arbitrary depth.
- pino's second positional argument is the destination stream
  (`pino(options, destination)`); a `destination` key inside the options object
  is silently ignored by pino v10. This cost a debugging session and is recorded
  here to prevent regression.
- `correlationId` is injected at emit time via `mixin`, reading the
  AsyncLocalStorage correlation scope — individual call sites never pass it.

### 3. Correlation: AsyncLocalStorage + defensive middleware

`runWithCorrelationId` scopes code; `CorrelationIdMiddleware` opens the scope per
HTTP request and mirrors the id back in the response header. A well-formed
inbound `x-correlation-id` (≤128 chars, printable ASCII without control
characters) is reused for distributed tracing; anything else (missing, too long,
CRLF injection attempts) gets a fresh UUID instead of echoing attacker input.

### 4. Error envelope: `{ code, message, details, correlationId }` with a Terminus passthrough

The global `AllExceptionsFilter` maps every unhandled error to the documented
envelope; unknown (non-HttpException) errors become
`{ code: "INTERNAL_ERROR", message: "Internal server error" }` without leaking
internals; array messages (ValidationPipe) are joined.

Exception: Terminus health checks deliberately throw their **own structured
payload** (`{ status, info, error, details }`). Such payloads are detected
(`isHealthCheckPayload`) and pass through verbatim, so Kubernetes probes and
monitoring keep parsing the documented Terminus contract. The envelope remains a
domain-error contract only. Correlation for those requests stays visible in the
logs (the logger mixin already captures it).

### 5. Health: Terminus + pluggable, opt-in readiness indicators

`HealthModule.forRoot({ indicators?: ReadinessIndicator[] })` — no indicator is
registered by default; apps opt in (e.g. the money modules of later milestones).

- Indicators are built on Terminus 12's `HealthIndicatorService` builder
  (`check(key).attempt(fn)`), which returns `HealthCheckAttempt` — a
  PromiseLike, **not** a real Promise; `ReadinessIndicator.check()` therefore
  returns `PromiseLike<HealthIndicatorResult>`.
- `HealthIndicatorService` instances are composed directly
  (`new HealthIndicatorService()`) — the class has no constructor dependencies,
  which keeps indicators usable in tests and in plain `forRoot` wiring without
  extra providers.
- Provided implementations: Postgres (`pg.Pool`), Redis (`ioredis`), RabbitMQ
  (`amqplib.connect`, timeout + abort-close). RabbitMQ v2 rewritten internally —
  no `@types/amqplib` needed.

### 6. Monorepo lib layout and the `nest build` quirk

Hand-converted monorepo (plain `nest build` is a **silent no-op** in monorepo
mode):

- `nest-cli.json`: `monorepo: true`, projects `bkdash`, `common`, `testing`.
- Root `tsconfig.json` carries the `@bkdash/*` path aliases (values must be
  relative — `./libs/...` — otherwise TS5090 without `baseUrl`).
- `npm run build` names each project explicitly:
  `nest build bkdash && nest build common && nest build testing`.
- The emitted `dist/` keeps a nested layout (plain tsc artifact shared between
  app and lib sources). A self-contained runtime bundle is a later-milestone
  concern; `typecheck` covers the whole program graph regardless, so no alias
  drift can hide.

### 7. libs/testing: pinned Testcontainers helpers

`startPostgres()` / `startRedis()` wrap the official Testcontainers modules:

- Default images pinned by tag (`postgres:18-alpine`, `redis:8-alpine` — steering
  rules forbid `latest`), overridable per call for version tests.
- Random host ports (Testcontainers default) — no local port conflicts.
- `stop()` is idempotent; callers own the lifecycle (typically `afterAll`).
- Connection URLs come from the containers' own
  `getConnectionUri()`/`getConnectionUrl()` (correct encoding/auth).

## Consequences

- All shared runtime behavior is exercised through `@bkdash/*` aliases in all
  three test layers; the libraries build as first-class projects.
- pino v10 destination argument and the Terminus PromiseLike builder are now
  load-bearing details — pinned by `^` ranges and guarded by unit/int tests.
- The wiring path for M0.6: services import `@bkdash/common` directly; Prisma
  wiring will consume the validated `AppConfig` (e.g. `DATABASE_URL`s) rather
  than raw env access.

## References

- `docs/design/16-libs.md` (libraries design)
- `docs/tasks/m0.md` (M0.5 scope)
- `docs/tasks/m0.5-verification.md` (verification with real output)
- `docs/adr/001-esm-vitest-rspack.md` (tooling baseline)
