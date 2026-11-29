# ADR-084: Completing the /v1 contract for the client (config, me, x-permission, idempotency)

Status: accepted (M7.9)

## Context

The Flutter client is built against this repository's `/v1` surface, and it
reported four blockers that were contract problems, not app problems:

1. no bootstrap endpoint — the app hardcoded the currency pair and the time zone;
2. no profile endpoint — after login it had only the raw JWT claims
   (`/v1/auth/me`) and no way to learn which sales customer it acts as, or that
   the account is not linked yet;
3. `/v1/me/orders` was paginated in practice but under-documented, and the
   customer had no way to cancel an order — only staff routes could;
4. the generated `openapi.json` carried no `servers`, no `x-permission`, and
   documented a 4xx/5xx response on only 33 of 141 operations, and no error
   schema that a generated client could share.

It also asked for the `Idempotency-Key` header on every write, "resolving the
approach for `POST /me/orders`", and for the error catalogue as data.

## Options

**Bootstrap and profile.**
(a) Add fields to `/v1/auth/me`. Rejected: that route is the identity service's
raw answer (claims), it has no access to sales data, and merging the two turns a
local JWT read into a cross-service call on every request.
(b) Add two routes: public `GET /v1/config` (deployment facts, no customer
data) and authenticated `GET /v1/me` (`{ user, customer }`, `customer: null`
when unlinked). Chosen.

**Unlinked accounts.** `/v1/me` could 404 like the rest of `/me/*`. Rejected: an
unlinked-but-signed-in user is a real state the app must render ("account not
linked yet"), not an error. `customer: null` says it once, and the scoped
routes keep their 404.

**Order cancellation by the customer.** (a) Leave it to staff. Rejected: the
client cannot ask for it, and the service already allows a customer-scoped
cancel. (b) Expose `POST /v1/me/orders/{orderId}/cancel`, scoped by the session
(the service's `customerId` is a hard scope, so a foreign id is 404). Chosen.

**Idempotency on `POST /me/orders`.** Making the header REQUIRED would be a
breaking change to an operation already published (`docs/api/openapi.md`,
"Breaking changes"). Chosen: optional but honoured, documented as something the
app must always send; new and existing state-transition routes keep it
required. The service dedupes on presence of the key, so the guarantee exists
the moment the client sends one, and no existing caller breaks.

**Contract metadata.** (a) Hand-write `x-permission` in every `@ApiOperation`.
Rejected: a second copy of the guards' truth, guaranteed to drift. (b) Post-
process the document from the gateway's own decorators: a static scan of
`@RequirePermissions`/`@Roles`/`@Public` for `x-permission`/`x-roles`/`security`,
and a single `applyContractConventions` for `servers`, the shared
`ErrorEnvelope` component and the standard failure statuses. Chosen. The
generator now fails the build if any operation lacks them.

**Error catalogue.** (a) Keep the markdown table as the source. Rejected: the
app would parse prose. (b) Generate `docs/openapi/error-codes.json` from
`libs/common/src/errors/error-catalog.ts` and test that the table, the catalog
and the JSON agree. Chosen.

**Order state matrix.** (a) Describe it in prose only. Rejected: the app needs
it to decide which buttons to render, and a copy in Dart drifts. (b) One
`ORDER_STATE_MATRIX` in `libs/contracts`, enforced by the service's status
checks, published in `GET /v1/config` as `orderStates`, and tabulated in
`docs/api/openapi.md`. Chosen.

## Decision

- `GET /v1/config` (public): `apiVersion`, `contractVersion`, the currency
  pair, the factory time zone, the money/pagination limits, the access-token
  TTL, and `orderStates`.
- `GET /v1/me`: `{ user: { userId, role, permissions }, customer: <snapshot>|null }`.
- `POST /v1/me/orders/{orderId}/cancel`: session-scoped, `Idempotency-Key`
  required, `reason` optional.
- `/v1/me/orders` returns `{ orders, total, limit, offset }` with no RPC `ok`
  discriminator (the reply is now destructured; it used to leak `ok: true`).
- `Idempotency-Key` on order create/confirm/cancel/reject, honoured in
  `OrderService` through the shared `idempotency_keys` table: replay on the same
  hash, `409 key_conflict` on a different body, `409 request_in_progress` while
  the first request runs, key released on a refusal or a thrown failure.
- Every operation documents `x-permission`, `servers` and the standard failure
  statuses, and every failure references one `ErrorEnvelope` schema.
- `docs/openapi/error-codes.json` is generated; `npm run errors:check` and a
  unit test keep it, the catalog and the doc in sync.

## Consequences

- The client can start from `/v1/config` and `/v1/me` with no hardcoded
  deployment facts, and can render order actions from `orderStates`.
- The contract grew from 141 to 144 operations. New paths and response statuses
  are non-breaking; no existing path, parameter or field was removed.
- `x-permission` and the error responses are generated, so a new route cannot
  land without them — the generator fails instead.
- The `Idempotency-Key` on `POST /me/orders` is optional, so the backend cannot
  guarantee a duplicate-free submit until the app sends one. This is a
  deliberate, documented trade: the alternative is breaking a published
  operation. A future `/v2` may make it required.
- The 19 staff list routes still return the RPC `ok: true` alongside their page
  (their response models omit it). It is undocumented extra data, not a missing
  field; `/v1/me/orders` — the client's history route — was fixed here.
- Staging is a deployment concern, not a contract one: the contract names its
  origin through `GATEWAY_PUBLIC_URL` in `servers`, and one frozen `/v1`
  document serves every environment.
