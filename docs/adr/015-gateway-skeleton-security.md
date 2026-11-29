# ADR-015: The gateway skeleton and security — local JWT verification with the kid, the three global guards and the no-database HTTP entry (M1.7)

## Status

Accepted

## Context

M1.7 builds the `gateway` app (docs/tasks/m1.md): the HTTP `REST` entry
with the path prefix `/v1`, Swagger/OpenAPI at `/docs`, helmet,
configurable CORS, schema validation of inputs, the common error envelope
and the correlation-id middleware; the JWT guard verifying **locally with
the public key (and `kid`)**; the permission guards (`@RequirePermissions`,
`@Roles`, `@Public`); and "the gateway registers no database health
indicator" — per 01-summary.md the gateway owns **no database at all**.
The verify items: e2e tests prove no token → 401, an expired token → 401,
a missing role or permission → 403, and `/docs` serving the schema.
Design source of truth: docs/design/04-auth.md (the permission catalog,
session rule 4) and docs/design/16-libs.md (common: the error envelope,
health, correlation). M1.8 (rate limiting + session revocation) and M1.9
(identity routes) build directly on this skeleton.

## Decisions

### 1. The skeleton comes from the generator minus the database — the gateway has no Prisma

`npm run gen:service -- gateway` scaffolds from the template app
(ADR-002's "template app of record": main, the health/config/logging
wiring, the correlation middleware, the tsconfig pair, tests, the k8s
base triple). The gateway then DELETES everything Prisma (the module, the
service, the schema, `prisma.config.ts`) — it owns no database, so the
prisma-loop service discovery (apps with a `prisma/schema` directory)
never picks it up. `HealthModule.forRoot()` is registered with NO
indicators, so `/health/ready` answers from the process alone — the
design sentence made literal. `/health/live` and `/health/ready` stay
UNPREFIXED (the container HEALTHCHECK and the k8s probes speak to them)
via the global-prefix exclusion list.

### 2. The JWT claims are a contract: `libs/contracts/src/jwt.ts`

The claims the auth service mints are the vocabulary every verifier
consumes, so the SCHEMA lives in `@bkdash/contracts`
(`accessTokenClaimsSchema`: `sub` uuid, `role` the closed enum,
`permissions` the wire-shape array, `sid` uuid — `.strict()`, with
`parseAccessTokenClaims` picking exactly the four claims out of a raw
JWT payload). The gateway validates a verified payload against it: a
token whose claims are mis-shaped — even one with a valid signature — is
not a token this system minted. auth's own `TokenService` (M1.4) is
deliberately left untouched; unifying its claim parsing onto the shared
schema is a later refactor, not an M1.7 churn.

### 3. The gateway verifies locally with the public key AND pins the `kid`

`JwtVerifier` (apps/gateway, jose): `jwtVerify` with `algorithms: ['RS256']`
pinned and the issuer required, then an explicit `kid` check — a token
whose header names another key generation fails key selection, which is
the "(and `kid`)" of the task text. The public key arrives from the
environment (`GATEWAY_JWT_PUBLIC_KEY`, PEM or base64-wrapped like auth's
Secret material), with `GATEWAY_JWT_KID` and `GATEWAY_JWT_ISSUER`
(default `bkdash-auth`) — all fail-fast validated at boot, the public key
refused unless it PARSES. The loader is its own class in apps/gateway, not
auth's `TokenService`: auth signs with BOTH halves, the gateway sees only
the public one. No token bytes or failure reasons ever reach the response
— the 401 is a fixed message and the guard logs the reason only.

### 4. The security stack is global by construction: three guards, `@Public` for the opt-out

`APP_GUARD` registers `JwtAuthGuard` → `RolesGuard` → `PermissionsGuard`
in that order (identity first, then role, then permission — each narrows
what the previous let in):

- `JwtAuthGuard` reads `Authorization: Bearer`, verifies locally and
  attaches the claims as `request.auth` (augmented Express type — `user`
  is left to auth frameworks the repo does not use). Every failure —
  missing, malformed, expired, bad signature, wrong `kid`/issuer, wrong
  claims shape — is **401**.
- `RolesGuard` (`@Roles(...)`) answers the token's `role` claim: a valid
  token of the WRONG role is **403** (identity proven, not allowed).
- `PermissionsGuard` (`@RequirePermissions(...)`) requires EVERY listed
  permission in the token's `permissions` claim and names what is
  missing. The claim is the single source — auth resolved it at mint
  time (ADMIN → the whole catalog, STAFF → its rows, CUSTOMER → empty) —
  so the guard does not re-derive anything and does not special-case
  ADMIN; an admin passes because the claim carries the catalog.
- `@Public` skips all three. The shared health module cannot carry the
  decorator, so the JWT guard ALSO exempts `/health/live` and
  `/health/ready` by path (deliberately narrow, anchored regex; a
  unit spec pins that `/health/something` is still guarded). Swagger's
  `/docs` + `/docs-json` are middleware routes and never reach a Nest
  guard.

### 5. One HTTP surface helper: `configureGatewayApp`

helmet, the CONFIGURABLE CORS policy, the `/v1` global prefix and
Swagger live in ONE function that `main.ts` AND every test call — tests
exercise exactly the production wiring. CORS comes from
`GATEWAY_CORS_ORIGINS`: empty (the default) disables CORS entirely
(secure default), `*` allows any origin, otherwise a comma-separated
list of bare `http(s)` origins validated at boot (no path, no query, no
user — a wrong entry fails the boot, not the browser). Swagger is built
with `addBearerAuth` so the schema documents the token contract.

### 6. Input validation is zod, per route, through one pipe

The repo's schema vocabulary is zod (contracts, every config loader) —
HTTP inputs follow it: `ZodValidationPipe(schema)` validates one route
parameter (`@Body(new ZodValidationPipe(schema))`) and turns a failure
into 400 `Validation failed` with the per-field issues attached; the
shared `AllExceptionsFilter` renders them inside the envelope's
`details` (as `details.issues`). The pipe is NOT global — a global pipe
without a schema can validate nothing — it becomes the pattern every
M1.9 identity route uses. zod v4 reports unknown keys with an empty path
and names them in the message (`.strict()` schemas), which the specs pin.

### 7. What the skeleton does NOT contain (the M1.8/M1.9 boundary)

No rate limiting, no Redis, no `auth.session.revoked` consumer (M1.8);
no identity routes — `/v1/auth/*`, `/me` and the admin user-management
proxies (M1.9). The spec's probe controllers (the routes the e2e guards
against) are TEST-ONLY: the shipped app surface is the identity route
`GET /v1` (`@Public`, `{service: 'bkdash-gateway'}`), the health probes
and the docs. No new database, no RabbitMQ connection, no readiness
indicator — the gateway is a pure HTTP edge for now.

## Consequences

- M1.8 hangs its rate limiter off the same global-guard chain (a fourth
  APP_GUARD) and its revoked-session store off `request.auth.sid`; the
  guard order makes "rate limit → verify → authorize" natural.
- M1.9's identity routes get their input schemas from the same
  zod-pipe pattern and their auth annotations from the same decorators;
  `/me` becomes `GET /v1/auth/me` returning `request.auth`.
- The `kid` pinning means key ROTATION later means re-configuring the
  gateway's `GATEWAY_JWT_KID` together with auth's — a deployment
  concern, made explicit here.
- The k8s base for the gateway (generated) carries the template's
  DATABASE_URL secret reference (optional) that the gateway never reads;
  harmless, and the M6 overlays can drop it.
- No new npm dependencies beyond the two the task names: `@nestjs/swagger`
  (the `/docs` OpenAPI contract) and `helmet` (the security headers).
