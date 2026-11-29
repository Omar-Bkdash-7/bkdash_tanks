# ADR-014: User and permission management — the ADMIN surface, actor re-verification, atomic suspension and the by-permission read (M1.6)

## Status

Accepted

## Context

M1.6 closes auth's management surface on top of M1.4's login and M1.5's
session engine (docs/tasks/m1.md): RPCs to **create STAFF accounts** (with
explicit permissions), **change permissions**, **change status (suspend /
activate)** and **list users**; the `auth_events` rows `USER_CREATED`,
`PERMISSIONS_CHANGED` and `STATUS_CHANGED` land in the enum that has been
waiting since M0.9; the catalog events `auth.user.created.v1` (→
notification) and `auth.user.status-changed.v1` (→ sales, gateway) are
added to the 12-events.md rows; the service-to-service
**`auth.users.by-permission`** (notification to auth) answers "email
addresses of staff alert recipients"; and **suspending a user revokes
every live session and publishes `auth.session.revoked`** — the
`{userId}` variant ADR-013 §3 reserved. The verify items: only ADMIN
manages users; suspending a user invalidates refresh; `by-permission`
returns only holders of the permission. Design source of truth:
docs/design/04-auth.md (`user_permissions` PK (userId, permission),
STAFF-only, `grantedBy`/`grantedAt`; the permission catalog as constants
in code — implemented since M0.5 as `@bkdash/common`'s `PERMISSIONS` with
`isPermission` whose doc comment anticipated exactly this task).

## Decisions

### 1. "Only ADMIN manages users" is enforced IN auth — the actor is re-verified from the database on every call

Every management message carries `actor: {userId}`; the handler then
re-reads the actor from **auth's OWN `users` table** and requires
**role ADMIN and status ACTIVE** (a PENDING admin has not yet proven its
email and cannot manage; a suspended admin even less). The broker is not
a trust boundary: an RPC claiming an admin id without being one gets
`{ok: false, reason: 'forbidden'}` and a `warn` log line, and the
gateway (M1.7) will re-check the JWT independently — defense in depth,
each layer verifying against its own source of truth. `by-permission` is
deliberately **actor-less** (the catalog defines it notification → auth):
it is a service-to-service read, not user management, and its only
secret is a list of staff email addresses that the caller (notification)
already needs to deliver alerts.

### 2. The RPC names follow the catalog pattern; five new queues

The task text names only `auth.users.by-permission`; the management RPCs
take the catalog's `<service>.<entity>.<action>` naming:
`auth.user.create`, `auth.user.set-permissions`, `auth.user.set-status`,
`auth.users.list` and `auth.users.by-permission` — the message name IS
the queue name, so `AuthRpcRunner` now serves **TEN** queues on the one
connection/channel (the M1.4/M1.5 pattern unchanged: plain handler
classes, options objects, the outbox worker on its confirm channel).

### 3. `create`: PENDING by rule 6, typed duplicates, the invitation event exactly as the catalog row says

`handleCreate` normalizes email/phone, pre-checks the duplicates
(`duplicate_email` / `duplicate_phone` — the M1.5 vocabulary) and runs
ONE transaction: `user.create` (role from the message — `STAFF` by
default, `ADMIN` allowed; **CUSTOMER is rejected at the contract**,
self-registration is M1.5's `auth.register`) + the STAFF permission rows
(each with `grantedBy = actor`) + the `USER_CREATED` audit row + the
outbox `auth.user.created.v1` with **exactly the catalog row's data**
`{userId, email, role, locale}` — no fullName, no phone; the invitation
email needs the address and the language only. The new user is
**PENDING** (rule 6: the first successful OTP activates and proves the
email); `locale` defaults to `ar`. A P2002 from a lost race maps
`meta.target` back to the typed reasons (the constraints are the last
word). The contract refinement rejects `role: ADMIN` + explicit
permissions up front — ADMIN holds the catalog implicitly.

### 4. `set-permissions` is a FULL replacement of a STAFF-only set

`handleSetPermissions` verifies the target exists and **role === STAFF**
(ADMIN and CUSTOMER targets answer `not_staff` — rewriting an implicit
holder is a design violation), then replaces in ONE transaction:
`deleteMany` + `createMany` with `grantedBy` (an empty array revokes
everything), plus the `PERMISSIONS_CHANGED` audit with metadata
`{permissions, by}`. **No event is emitted** — the propagation mechanism
is the fresh access token: M1.5's rotate re-resolves permissions on every
refresh, so the change reaches the JWT at the staff member's next
refresh (proven in e2e). Catalog membership is validated against
`@bkdash/common`'s `isPermission` — an unknown permission string is a
contract violation (thrown), not data to store. Contracts stays
layer-agnostic: `permissionWireSchema` checks only the structural shape
(`/^[a-z]+:[a-z-]+$/`, ≤ 60 chars); the catalog lives in common.

### 5. `set-status` takes an END state; suspension is one transaction of status + audit + event + session revocation

The message carries the desired END state (`ACTIVE` | `SUSPENDED` —
`PENDING` is not an end state; it is left by the first OTP, rule 6):

- **Same state** → idempotent no-op success, no audit, no events.
- **`ACTIVE` on a PENDING target** → `{ok: false, reason:
  'pending_activation'}` — an admin cannot skip the email proof that
  rule 6 requires.
- **A real transition** → ONE transaction: `user.update` + the
  `STATUS_CHANGED` audit (`{from, to, by}`) + the outbox
  `auth.user.status-changed.v1 {userId, from, to}` (actor = the admin) +
  on suspension `SessionService.revokeAllSessions(tx, userId, ctx)`.

`revokeAllSessions` is the **in-caller-transaction** variant the
suspension needs (ADR-013's `revokeFamily` owns its own transaction and
stays for logout/reuse): `updateMany({userId, revokedAt: null})` + the
outbox `auth.session.revoked {userId}` scoped `User`, actor = the acting
admin — no audit row (the caller's `STATUS_CHANGED` is the audit).
The events commit WITH the status change they describe; the M1.5
refresh-time suspension check (`suspended → silent invalid`) is already
in place, and a revoked token presented later answers
`{ok: false, reason: 'revoked'}` with `TOKEN_REUSE_DETECTED` — the
suspension's revocation IS a revocation.

### 6. `users.list` pages the admin view with the EFFECTIVE permission set

`limit` 1–100 (default 20), `offset` ≥ 0 (default 0), `role`/`status`
filters, newest first (`createdAt desc, id desc`), `total` for the pager.
Each summary carries `permissions` as the **effective** set: the
`user_permissions` rows for STAFF, `[]` for ADMIN (implicit catalog) and
CUSTOMER (none) — the shape an admin UI needs without inferring.

### 7. `by-permission`: ACTIVE holders only — STAFF by row, ADMIN implicitly

`handleByPermission` answers `{ok: true, permission, emails}` (always
`ok` — an invalid permission string never reaches the query because the
catalog check throws first) with ACTIVE holders only: STAFF via the
relation filter (`permissions: {some: {permission}}`) plus **ALL active
ADMINs implicitly**. The implicit-admin clause is an operational choice,
pinned here: the RPC's purpose is "who must receive the alerts for this
permission" (12-events.md), and an alert with no STAFF holder must still
reach the ADMINs — dropping them would make the first staff member's
absence an alert blackout. Emails are sorted for deterministic output.

## Consequences

- The `ROLE_CHANGED` enum value (present since M0.9) stays unused — role
  changes are not part of M1.6's contract; the enum row is there if a
  later milestone promotes/demotes.
- The M1.7 gateway consumes `auth.user.status-changed.v1` (drop JWT
  caches / reject suspended users server-side) and
  `auth.session.revoked {userId}`; sales reacts to the same status
  event.
- Notification consumes `auth.user.created.v1` (the invitation email)
  and calls `auth.users.by-permission` for alert routing; its consumer
  work is a later milestone.
- Permission changes reach users at their NEXT refresh, not
  immediately — a staff member keeps the old access token's set for up
  to the access-token TTL. The gateway's token check + the status event
  cover the sensitive cases (suspension is immediate by event).
- No new npm dependencies for M1.6 (contracts/common/messaging/outbox
  are workspace libs; `isPermission` existed since M0.5).
