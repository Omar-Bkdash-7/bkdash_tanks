# ADR-017: The gateway identity routes — HTTP as a translation of the auth RPC contracts, and two failure vocabularies (M1.9)

## Status

Accepted

## Context

M1.9 (docs/tasks/m1.md) hangs the identity surface on the M1.7/M1.8
gateway:

> - `/v1/auth/register`, `/otp/request`, `/otp/verify`, `/refresh`,
>   `/logout`, `/me`, plus user-management routes for ADMIN.
> - Full OpenAPI with examples.
>
> Verify: an e2e flow: register, request OTP, read the code from Mailpit,
> verify, `/me`, refresh, logout, then refresh fails. Design: 04-auth.md

Everything it needs exists: the three global guards and the decorators
(ADR-015), `@OtpRoute()` + the two named throttlers over the shared Redis
store (ADR-016), `ZodValidationPipe`, `CurrentUser`, the register/OTP/
refresh/logout/management contract schemas in `libs/contracts/src/rpc.ts`
(including the additive `rate_limited` reason), `RpcClient` from
`libs/messaging`, and the Mailpit helper in `libs/testing`. What the task
does NOT name is the shape of the admin routes, and the design file has no
HTTP section at all — 04-auth.md describes tables, Redis keys and rules,
never URLs. That gap is decision 8 below.

## Decisions

### 1. The gateway translates HTTP into contract messages — it owns no identity logic

Every route is: validate the body with the contract's schema → build the
contract message by adding the server-side fields (the socket's `ip`/
`userAgent`, the verified `sub` as the management `actor`) → one RPC →
map the typed `{ ok: false, reason }` onto HTTP. The controllers therefore
take and return CONTRACT types; nothing here re-implements a rule auth
already enforces. The seam is `AuthRpcPort` (nine methods), implemented by
`AuthRpcClient`; the unit specs fake the port, the e2e uses the real one.

Trade-off: two thin layers (port + client) instead of one controller
calling `RpcClient` directly. Paid for by the fact that the controller
specs run without a broker and the transport tests are 6 focused cases.

### 2. REST bodies are DERIVED from the message schemas, with two additive contract exports

`registerBodySchema = authRegisterMessageSchema.omit({ ip, userAgent })`
and so on for the five other messages: the gateway accepts exactly the
fields auth consumes and rejects everything else with 400 (the message
schemas are `.strict()`), and the server-derived fields cannot be supplied
by a client.

Two things surfaced while doing this and are worth recording:

- `.omit()` in zod v4 **throws** on an object schema that carries a
  refinement (`.omit() cannot be used on object schemas containing
  refinements` — `node_modules/zod/v4/core/util.js`). Only
  `authUserCreateMessageSchema` is refined, so its account fields were
  extracted into an exported `authUserCreateFieldsSchema` which the
  message `.extend()`s and the REST body reuses (plus its own STAFF-only
  refine, so the combination is a 400 rather than a contract violation at
  the broker).
- The E.164 rule was a private pattern in `rpc.ts`; the HTTP body needs
  the same rule. Rather than copy the regex into the gateway,
  `e164PhoneSchema` is now exported and used by both. Both changes are
  ADDITIVE (new exports, identical validation behavior) — no schema was
  renamed, loosened or removed.

Trade-off: the contracts library grew two exports that exist for a
consumer. Accepted: the alternative is a second copy of the phone rule,
which is the kind of drift this repo's "contracts are the vocabulary"
rule exists to prevent.

### 3. Both directions of the wire are parsed; transport failures are two statuses

`AuthRpcClient.call()` parses the outgoing message (a malformed message is
a gateway bug and never reaches the broker), then parses the reply against
its response schema (a reply this system did not mint is not data). The
HTTP request's correlation id rides the RPC, so auth's `auth_events.metadata`
and the gateway's log line share one id.

Failure vocabulary, deliberately split:

- **503** `SERVICE_UNAVAILABLE` when no transport exists (no
  `GATEWAY_RABBITMQ_URL`, or the reply consumer is not up): the identity
  surface is unusable, the process is fine — health probes and `/docs`
  still answer;
- **502** `BAD_GATEWAY` for a broker error, an RPC timeout (10 s, longer
  than `RpcClient`'s 5 s default because verify/register do a transaction
  plus an ephemeral publish) or an auth reply `{ error }`;
- **502** as well for a reply violating its contract, with the issues
  logged: an upstream speaking another dialect must not be rendered to a
  client.

The user agent is capped at the contract's 300 characters when the message
is built — a long header is noise, not a client error, and must not turn a
login into an exception at the contract boundary.

### 4. The error mapping is one table, and anti-enumeration is enforced at the edge

| auth answer | HTTP |
| --- | --- |
| register ok | 201 `{ userId }` |
| `duplicate_email` / `duplicate_phone` | 409, `details.reason` |
| `rate_limited` | 429 (retryable, unlike a duplicate) |
| otp request (any outcome) | 202 `{ ok: true }` |
| verify ok | 200 tokens |
| verify `invalid` | 401, `details { reason, attemptsLeft }` |
| verify `locked` | 429 |
| verify `not_found` | 401 (the contract's own vocabulary, unchanged) |
| refresh ok | 200 tokens |
| refresh `invalid` / `revoked` | 401 with a distinct message |
| logout (any outcome) | 200 `{ ok: true }` |

The constant `{ ok: true }` of `otp/request` is design rule 3 enforced at
the EDGE, not merely inside auth: an unknown account, a suppressed resend
and a spent budget are indistinguishable to the caller. `not_found` on
verify passes through as the contract's reason — verify is a different
disclosure surface than request, and inventing a mapping here would hide a
fact auth already decided to tell.

### 5. Refresh, logout and registration are public because their body IS the credential

`@Public()` on `register`, `otp/*`, `refresh` and `logout`: requiring a
live access token to refresh or log out would make an expired access token
un-loggable-out, which is exactly when a client needs them. The
credential in those bodies (the OTP, the refresh token) is what auth
verifies. The two OTP routes carry `@OtpRoute()`, so the stricter OTP
throttler of ADR-016 applies on top of the general budget — the reason
that decorator exists.

`GET /v1/auth/me` is the ONLY authenticated identity route and answers
`request.auth` verbatim: the claims the guard verified LOCALLY. No RPC, no
database, no re-resolution — a profile endpoint that calls auth on every
request would undo the reason the gateway verifies tokens locally at all.

### 6. Lifecycle: the adapter owns its channel, and a brokerless boot is still a boot

`AuthRpcClient` opens its OWN amqplib connection and channel at bootstrap
(Direct Reply-To requires the reply consumer to live on the publishing
channel, so it cannot share the revocation consumer's channel), starts the
`RpcClient`, and on shutdown stops the consumer, closes the channel with a
capped `Promise.race` (a broker-killed channel never settles its close
promise — the M1.3 lesson) and the connection. An optional
`AUTH_RPC_TRANSPORT` override lets a host own the transport, mirroring the
M1.8 storage overrides.

Absent `GATEWAY_RABBITMQ_URL` does NOT fail the boot: it logs one warning
and the identity routes answer 503. Trade-off, stated plainly: this keeps
M1.7's brokerless boots and the M1.8 specs that do not need RabbitMQ
valid, and keeps `/health/ready` meaningful (the process is ready to serve
the routes it can), at the cost of a production misconfiguration showing
up as 503s on the identity surface rather than as a crash-loop. The
`GATEWAY_RABBITMQ_URL` variable is already required by any deployment
that wants the revocation consumer, so the two arrive together.

### 7. OpenAPI is written by hand BESIDE the zod schemas

No class DTOs exist in this repo (validation is zod), so
`@nestjs/swagger` cannot infer anything from the signatures: every route
declares `@ApiBody`/`@ApiResponse` with an explicit JSON schema AND the
example `apps/gateway/test/identity.e2e-spec.ts` actually sends. The e2e
asserts the document lists all nine paths and that the register example is
the flow's own email — the published contract cannot silently drift from
the verified flow.

Trade-off: two descriptions of one body (zod + JSON schema) — the accepted
cost of keeping a single validation vocabulary in the repo.

### 8. The admin routes are `/v1/users/*` — a gap in the design, flagged

The task says "plus user-management routes for ADMIN" and the design has
no HTTP section, so the paths are a decision, not a quotation:

- `POST /v1/users` (create STAFF/ADMIN), `GET /v1/users` (paged list),
  `PATCH /v1/users/{userId}/permissions`, `PATCH /v1/users/{userId}/status`.

They are the `users` resource, not a sub-path of `/auth` (which is about
sessions): the identity routes authenticate CALLERS, these administer
ACCOUNTS. **Open question for the owner**: if a naming convention for
admin routes exists outside the design files, these four paths should be
renamed to it — nothing else depends on them yet (M1.10's smoke script is
the first consumer).

The guard is `@Roles('ADMIN')` and NOT `@RequirePermissions('users:manage')`:
M1.6's rule is "only ADMIN manages users", enforced by auth against its
own database. Adding the permission requirement would admit a STAFF
account holding `users:manage`, forward it, and have auth refuse it —
a guard contradicting the service behind it. The actor of every management
message is the verified token's `sub`, never a body field, which is why the
REST bodies omit `actor`.

### 9. One observation from the e2e: the access token is not guaranteed to rotate

The first draft asserted that refresh returns a different access token.
It does not: an access JWT carries no `jti`, so within the same second the
payload and the RS256 signature are byte-identical even though the refresh
token rotated. The test now asserts what rule 5 actually promises (the
refresh token rotates, the old one is dead) and that the fresh pair WORKS.
Noted here because the deterministic-token property is a real (harmless)
characteristic of the current `TokenService`: it makes access tokens
non-unique per mint, which matters only if something ever counts or
blacklists individual access tokens.

## Consequences

- The HTTP surface of M1 is complete: six public/auth identity routes and
  four ADMIN routes, all documented at `/docs` with the examples the e2e
  sends.
- M1.10's smoke script and the M1.11+ Kubernetes probes now have real
  routes to exercise; the gateway needs `GATEWAY_RABBITMQ_URL` in its
  deployment for the identity surface to answer anything but 503.
- The gateway now opens a SECOND broker connection (RPC beside the
  revocation consumer). Two connections are cheap; keeping them separate
  keeps their lifecycles independent.
- Contracts gained exactly two additive exports (`e164PhoneSchema`,
  `authUserCreateFieldsSchema`) — additive only, no schema behavior
  changed.
- Known trade-offs: two descriptions of each body (zod + OpenAPI), the
  admin paths are an invention pending the owner's convention, and a
  brokerless gateway serves identity 503s instead of failing its boot.
- No new npm dependencies: `@nestjs/swagger`, `jose`, `amqplib`, `zod` and
  the messaging contracts were already in place from M1.4–M1.8.
