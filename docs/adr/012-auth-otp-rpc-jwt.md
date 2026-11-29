# ADR-012: The auth login RPCs — anti-enumeration semantics, the RS256 access token and the M1.4 wiring (M1.4)

## Status

Accepted

## Context

M1.4 closes the login loop: `auth` serves two RPC messages — `auth.otp.request`
and `auth.otp.verify` — over RabbitMQ queues named after the message, answers
the request with a response that **does not distinguish an existing account
from a missing one** (docs/design/04-auth.md OTP rule 3), and on the first
successful verification activates the account (rule 6) and mints an access
token: **10–15 minutes, signed with an asymmetric key and a `kid` (keys from
a Secret), carrying `sub`, `role`, `permissions`, `sid`** (session rule 4).
The code itself is delivered by publishing the ephemeral
`notification.otp.send` command built in M1.3. The task text fixes the WHAT;
the decisions below resolve the contract strictness, the enumeration
semantics, the token mechanics and the service wiring.

One naming note of record: `docs/design/12-events.md`'s RPC list does not
contain `auth.otp.*` — the **task text is the source of truth** for these
two message names, exactly as the design table is for the RPCs it lists.

## Decisions

### 1. The RPC contracts: message name = queue name, and every schema is `.strict()`

`libs/contracts/src/rpc.ts` declares:

- `AUTH_OTP_REQUEST_RPC = 'auth.otp.request'`, `AUTH_OTP_VERIFY_RPC =
  'auth.otp.verify'` — like every catalog RPC the message name IS the queue
  name (request/reply over RabbitMQ, `RpcServer`/`RpcClient` from
  `@bkdash/messaging`).
- `authOtpRequestMessageSchema`: `email` (≤ 254) + optional audit context
  `ip` (≤ 45) / `userAgent` (≤ 300). The response is the **constant
  `{ ok: true }`** — `authOtpRequestResponseSchema` accepts exactly that
  object, one key, nothing else.
- `authOtpVerifyMessageSchema`: `email` + `code` (`\d{4,10}` — length-agnostic
  because `AUTH_OTP_CODE_LENGTH` is configurable; the store comparison and
  attempt accounting are exact to the configured policy) + the same optional
  context. The response is a **closed union**: success
  `{ ok: true, accessToken, tokenType: 'Bearer', expiresInSeconds }` or
  failure `{ ok: false, reason: 'invalid'|'locked'|'not_found',
  attemptsLeft? }` — `attemptsLeft` only rides `invalid`.

All four schemas are `.strict()`. On messages this is contract hygiene (an
unknown field is a client bug, not data to ignore); on the request RESPONSE
it is the **anti-enumeration guarantee itself** — a permissive object schema
would strip an accidental `userId` and ship it, which is precisely the leak
rule 3 forbids. A unit test pins this (`{ ok: true, userId }` must fail
parsing).

### 2. Anti-enumeration is about the RESPONSE, not the side effects

The response is identical for a known, an unknown, a suspended and a
cooldown-limited account — `{ ok: true }` in all four cases. The side
effects are deliberately NOT identical:

- **unknown account**: nothing at all — no issue, no Redis record, no
  command, no email, no audit row. Issuing OTPs for dead inboxes would be an
  email-bombing vector aimed at arbitrary addresses.
- **suspended account**: same nothing — the login path is closed for
  suspended users by definition.
- **cooldown**: no re-issue, no command, no email, no audit row; the
  suppression is logged internally (`outcome: 'cooldown'` with
  `retryAfterMs`) only.
- **known + issuable**: issue (HMAC'd store record), publish the ephemeral
  command with `ttlMs = codeTtlSeconds * 1000`, and write the `OTP_REQUESTED`
  audit row — metadata carries counters (`ttlSeconds`) only, never the code.

The verify side is asymmetric BY DESIGN (the response is allowed to differ —
only the request must not enumerate): an unknown email answers
`{ ok: false, reason: 'not_found' }` **without an audit row** (nothing to
audit for an address never invited), while wrong/locked codes audit
`OTP_FAILED` (metadata `{ attemptsLeft }`) / `OTP_LOCKED` for the real
account. Redaction holds everywhere: no handler log line or audit row ever
contains the code or the address (unit-tested by grepping captured log
lines).

### 3. The access token: RS256 + `kid` via `jose`, keys fail fast on a pair mismatch

`apps/auth/src/token/` holds the mint:

- **`jose`** signs and verifies (ESM-native, zero dependencies, first-class
  `kid` support). `SignJWT` with header `{ alg: 'RS256', kid, typ: 'JWT' }`;
  verification pins `algorithms: ['RS256']` and checks `iss` — a token
  signed with another algorithm or by another issuer never verifies.
  A one-line jose gotcha is encoded in the service: `setExpirationTime(n)`
  with a NUMBER is an **absolute epoch-seconds timestamp** (not an offset),
  so the service computes `now + ttl` explicitly — a fresh token must never
  be born expired.
- Claims exactly as rule 4 mandates: `sub`, `role`, `permissions`, `sid`,
  plus `iss`/`iat`/`exp`. `sid` is a **uuid v7 minted per successful
  verification** (`newEventId()`, time-ordered); M1.5 binds the
  refresh-token family to it and M1.8 revokes sessions through
  `auth.session.revoked` — the `LOGIN` audit row's metadata carries it.
- **`loadTokenConfig`** reads `AUTH_JWT_PRIVATE_KEY` / `AUTH_JWT_PUBLIC_KEY`
  (raw PEM **or** base64-encoded PEM — how a k8s Secret lands in an env
  var), `AUTH_JWT_KID`, `AUTH_JWT_ACCESS_TTL_SECONDS` (bounded **600–900**,
  default 900 — the design window, enforced, not advisory) and
  `AUTH_JWT_ISSUER` (default `bkdash-auth`). One aggregated fail-fast pass,
  and a **pair-match check**: the loader derives the public key from the
  private one and refuses an env where the halves disagree — a copy-pasted
  key from another environment must never reach a token.
- The private key signs; the public key alone verifies. The M1.7 gateway
  will verify locally with the public half + `kid` and never call auth —
  a spec proves this "gateway parity" by verifying with a service instance
  that holds only a matching public key.

### 4. The success path: one transaction, the first verification is the proof

On `status: 'ok'` from the OTP store, `grantSession` runs ONE
`prisma.$transaction`:

1. `user.update` — `status: 'ACTIVE'` (PENDING → ACTIVE on the first
   successful verification, rule 6; an already-ACTIVE user stays ACTIVE and
   idempotent), `lastLoginAt: now`, and `emailVerifiedAt: now` **only when
   it is null** — the first verification is the proof of the address;
   re-verifying a verified address must not rewrite that timestamp.
2. `authEvent.create` — `OTP_VERIFIED`.
3. `authEvent.create` — `LOGIN` with metadata `{ sid }`.

Then the permission set is resolved (ADMIN → the whole `ALL_PERMISSIONS`
catalog implicitly, STAFF → its `user_permissions` rows, CUSTOMER → empty),
and the token is signed. The response carries `expiresInSeconds` = the
configured TTL so a client can schedule its refresh without parsing the JWT.

### 5. Wiring: a plain handlers class + one lifecycle runner; brokerless boot stays legitimate

`OtpRpcHandlers` is a **plain class taking an options object**
(`prisma`, `otp`, `otpConfig`, `tokens`, `publishOtp`, `logger?`) — no Nest
decorators, no DI gymnastics; the runner news it up. `AuthRpcRunner` is the
lifecycle hook (the M1.3 `OtpCommandRunner` pattern):
`onApplicationBootstrap` opens one amqplib connection + channel,
`RpcServer.serve` per queue, and hands the handlers a `publishOtp` closure
that publishes the ephemeral command **through the same channel**;
`onApplicationShutdown` cancels the consumers and closes (the channel close
is raced against a 1 s cap — a channel killed by the broker never settles
its close promise, the M1.3 lesson). A missing `AUTH_RPC_RABBIT_URL` token
makes the runner a **no-op**, so bare boots (the generated e2e, unit tests)
keep working; `main.ts` of the real service, by contrast, calls
`loadAuthRuntimeConfig()` — one aggregated fail-fast over
`AUTH_RABBITMQ_URL` + `loadOtpConfig` + `loadTokenConfig` — and passes the
result as `auth` into `AppModule.forRoot`, so an invalid environment never
starts the app. `main.ts` also enables shutdown hooks for the runner.

`AppModule.forRoot({config, logger, auth?, prismaUrl?, otpStore?})` provides
the M1.4 stack (PrismaModule, OtpModule, `TokenService`, `AuthRpcRunner`)
only when `auth` is present — the M0.6 opt-in pattern, unchanged in shape.
`otpStore` remains the tests-without-Redis override; `redisUrl` comes from
`AUTH_REDIS_URL` in the environment. One internal adjustment: `OtpModule`
now **exports `OTP_CONFIG`** (global module) — a global module shares only
its exports, and the runner needs the policy to size the command TTL; it
injects the same symbol `OtpModule` provides, so there is exactly one
provider of the token and one source of truth for the value.

### 6. Dependencies (one-line justification)

- `jose@^6.2.17` (runtime) — the audited JWT/JWS library (zero-dep,
  ESM-native, `kid` first-class); hand-rolling RS256 sign/verify on the
  node crypto primitives is where encode/verify bugs live.

## Consequences

- M1.5 (`auth.register`, refresh rotation) binds the refresh-token family
  to the `sid` minted here and reuses `loadTokenConfig`'s secrets; the
  LOGIN audit row's metadata already carries it.
- The M1.7 gateway verifies tokens locally with the public key + `kid`
  (both from a Secret); it needs no auth round-trip, and `expiresInSeconds`
  tells clients when to refresh without parsing the JWT.
- `auth.otp.request`'s constant response is a hard contract: any future
  "helpful" field (rate-limit hints, user existence) would re-open the
  enumeration hole the schema now structurally forbids.
- The e2e suite now boots the full stack on Testcontainers (the
  `otp-rpc-flow` spec) — heavier than the M0 boot smoke, still a local gate
  (CI runs unit + int only, per the M0.10.2 decision).
