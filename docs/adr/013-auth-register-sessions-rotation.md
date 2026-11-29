# ADR-013: Registration, refresh-token rotation and logout — the session engine, reuse detection and the M1.5 wiring (M1.5)

## Status

Accepted

## Context

M1.5 builds on M1.4's login: **`auth.register`** creates a customer (email,
phone, role CUSTOMER, status PENDING) and publishes `auth.user.registered`
through the transactional outbox (M0.8's first in-app consumer); **refresh
tokens rotate on every use** and only their SHA-256 is ever stored, with a
`familyId` grouping the chain (docs/design/04-auth.md, the
`refresh_tokens` table and session rule 5); **reuse of a revoked token
means possible theft** — the whole family is revoked and
`TOKEN_REUSE_DETECTED` is logged; and `auth.refresh`, `auth.logout` plus
the `auth.session.revoked` event close the lifecycle. The task text fixes
the WHAT; the decisions below resolve the token mechanics, the rotation
race semantics, the logout idempotency and the typed duplicate errors.

## Decisions

### 1. The refresh token is a JWT whose `jti` IS the `refresh_tokens` row id

`TokenService.signRefreshToken` mints a second token kind with the SAME
RS256 key/kid as the access token, claims `{sub, sid, fam, jti}`:

- **`jti` = the row id** (`newEventId()`, uuid v7) — the design's "id = JWT
  jti"; every rotation is then a primary-key insert + a conditional update,
  no hash lookups needed.
- **`fam` = the rotation family id** (uuid v7, minted at session start) —
  present ONLY on refresh tokens, so an access token presented to
  `auth.refresh` fails `verifyRefreshToken` outright (the `fam` check), and
  a refresh token carries no `role`/`permissions` (minting access rights
  from a stolen refresh token requires a DB round-trip anyway, where
  suspension is checked).
- **`sid`** — the session id minted at LOGIN (M1.4's `LOGIN` audit
  metadata); the family binds to the session and M1.8 revokes it via
  `auth.session.revoked`.

Storage is hash-only: `sha256(token)` (hex, `Char(64)`, unique) — the
`tokenHash` column is the ONLY representation ever persisted; log lines,
audit metadata and outbox envelopes are unit-tested by grep to never carry
token bytes. `expiresAt = now + AUTH_REFRESH_TTL_SECONDS` (bounded
600 s – 90 days, default 30 days; the design fixes no number so it is
configurable, fail-fast like every loader).

### 2. Rotation: verify-by-signature, then hash-match, then a conditional update — losing that race IS reuse

`SessionService.rotate(presented)`:

1. `verifyRefreshToken` (signature/expiry/issuer/`fam`) → `invalid` on any
   mismatch.
2. Load the row by `jti`; `userId`/`familyId` must match the claims → else
   `invalid`.
3. **Reuse detection**: `revokedAt !== null` (already rotated away or
   revoked) OR `tokenHash !== sha256(presented)` (bytes that were never
   issued under a live jti — signature forgery with a replayed id cannot
   pass this) → `revokeFamily` + `TOKEN_REUSE_DETECTED` + the event →
   status `reuse`.
4. The rotation itself is ONE transaction: a **conditional update**
   (`updateMany({where: {id, revokedAt: null}})`) flips `revokedAt` +
   `lastUsedAt` + `replacedById` = newJti, then inserts the new row
   (same `familyId`, fresh `jti`). `count !== 1` means another request
   rotated first — the presented token is revoked NOW, so by the letter of
   rule 5 this is reuse: `revokeFamily` + audit + event, status `reuse`.
   Two concurrent refreshes of the same token are therefore the
   stolen-token signal, not a benign retry — deterministic, no advisory
   locks needed.
5. The fresh ACCESS token re-resolves `role`/`permissions` from the DB
   (ADMIN → catalog, STAFF → rows, CUSTOMER → none via the shared
   `resolveUserPermissions`), so permission changes propagate at the next
   refresh without a re-login. A suspended or deleted user → the family
   dies **silently** (no theft audit — M1.6 owns the suspension event),
   status `invalid`.

### 3. Reuse = revoke the family; logout = the same revocation with a `LOGOUT` audit — both through the outbox, atomically

`revokeFamily` is one transaction: `updateMany({familyId, revokedAt: null})`
→ `authEvent.create` (`TOKEN_REUSE_DETECTED` with metadata
`{familyId, jti}`, or `LOGOUT` with `{}`) → `outbox.add(tx, envelope)`.
The local state change and the `auth.session.revoked` event commit
atomically (the one-transaction rule of 13-flows.md); the M0.8 worker
publishes it with broker confirms. The event data is `{sid}` — one session
(the `{userId}` variant is reserved for M1.6's suspension) — and the
envelope inherits the RPC request's `correlationId` for trace continuity.

**Logout is idempotent and leaks nothing** (the OTP rule 3 discipline
applied to logouts): an unknown, stale, already-revoked or hash-mismatched
token is a **no-op with NO event and NO audit** — logout is NOT reuse
detection; a second tab's stale logout is normal client behavior. A valid
token revokes the whole family, audits `LOGOUT`, and emits the event; the
RPC response is the constant `{ ok: true }` in every path.

Consequence, pinned deliberately: refreshing a LOGGED-OUT token is reuse of
a revoked token → `revoked` + `TOKEN_REUSE_DETECTED` + event. Rule 5 does
not distinguish logout-revoked from rotation-revoked; safe-by-default.

### 4. Registration: typed duplicate answers, the unique constraints as the last word, the outbox row atomic with the insert

`RegisterRpcHandlers.handleRegister` normalizes the contact fields
(canonical email, E.164 phone — the message schema already enforces E.164),
pre-checks `users` by email and phone to answer the M1.5 verify item's
"CLEAR error" as typed failures
(`{ok: false, reason: 'duplicate_email' | 'duplicate_phone'}` — a
field-renderable answer, not a transport `{error}` blob), then runs ONE
transaction: `user.create` (CUSTOMER, PENDING) + `authEvent`
(`USER_REGISTERED`) + `outbox.add` (`auth.user.registered.v1`, data
`{userId, email, phone, fullName}`, actor `{userId}` — self-registration,
scope `User`). A P2002 from a concurrent registration (the lost race)
maps `meta.target` back to the same typed reasons — the pre-check is an
optimization, the constraints are the truth. An unexpected DB error
propagates (never swallowed as a duplicate).

### 5. Wiring: three handlers, five queues, the outbox worker on a confirm channel

`AuthRpcRunner` now serves FIVE queues (`auth.otp.request`, `auth.otp.verify`,
`auth.register`, `auth.refresh`, `auth.logout`) on one connection/channel
and news up `OutboxService`, `SessionService` and the three handler classes
(plain classes + options objects, the M1.4 pattern). The outbox side gets a
**confirm channel** + `setupTopology(channel, {bindings: []})` (asserts the
`bkdash.events` exchange only — binding is each CONSUMER's job) +
`EventPublisher` + `OutboxWorker.start()`, stopped on shutdown.

To make the correlation id reachable inside handlers, `RpcServer.serve` now
calls `handler(req, ctx: RpcHandlerContext)` with
`{correlationId?, messageId?}` from the AMQP properties (exported from
`@bkdash/messaging`). Auth audit rows (`OTP_REQUESTED`, `OTP_FAILED`,
`OTP_LOCKED`, `LOGIN`) carry the request's correlation id in metadata for
trace continuity; `auth.session.revoked` envelopes inherit it directly.

`loadAuthRuntimeConfig` composes `refresh: loadRefreshConfig(env)`;
`AppModule` provides `REFRESH_CONFIG`. No new npm dependencies — the outbox,
messaging and contracts pieces are workspace libraries (M0.8/M1.2).

## Consequences

- M1.6 (user management) suspends via `auth.session.revoked {userId}` and
  the silent family-revocation path is already in place for refresh-time;
  it owns the suspension EVENT emission.
- The M1.7 gateway consumes `auth.refresh`/`auth.logout` on the user's
  behalf and can treat `reason: 'revoked'` as "re-login required".
- `auth.user.registered.v1`'s consumers (sales, notification — the
  12-events.md rows) can now be built against a live event stream.
- The rotation race means a client MUST adopt each new refresh token
  immediately; replaying an old one kills the session (that is the point).
