# ADR-031 — Gateway routes for inventory and procurement (M2.11)

Status: accepted (M2.11).

## Context

M1.9 proved the pattern: the gateway verifies JWTs and translates HTTP onto
RPC messages, with `auth` behind the broker. M2.11 exposes the inventory and
procurement surface — `/v1/items`, `/v1/stock/*`, `/v1/stock-adjustments`,
`/v1/suppliers`, `/v1/purchase-invoices`, `/v1/supplier-payments` — with
permissions, cost visibility and OpenAPI examples.

## Decisions

**1. One generic domain transport, not a method per queue.**
`DomainRpcClient` implements `DomainRpcPort.call({ queue, request, payload,
response })` and parses the payload and the reply with the contract schemas.
Auth's port is explicit because it has nine hand-written flows; the domain
surface has thirty-one contracts whose shapes are already the messages, so a
generic round trip keeps the client honest (the schemas ARE the API) and
leaves the typing to the controller's `call<T>` argument. Failure semantics
are auth's: 503 without a broker, 502 for a broker error, timeout or a reply
that violates its schema. The transport is 15 s, because a purchase invoice's
create/confirm crosses into inventory before it answers.

**2. REST bodies are validated by the gateway, messages by the contract.**
Every route pipes its body/query through a zod schema (400 with the issue
list), injects the actor from the verified token — never a body field — and
then the client re-parses the complete message against the contract. Two
layers on purpose: the HTTP schema says what a client may send, the contract
says what a service will accept; a mismatch is a gateway bug and surfaces as
a 502 rather than as a silently different request.

**3. Refusals map to statuses in one place.**
`throwRefusal` turns `{ ok: false, reason }` into 404 (`not_found`,
`supplier_not_found`), 409 for state/version/duplicate clashes (`not_draft`,
`version_conflict`, `already_voided`, `payments_allocated`,
`request_in_progress`, …) and 422 for everything else (invalid money, unknown
item, insufficient stock). An unmapped reason is still a 422: a refusal is
never rendered as a 500.

**4. Costs are hidden by the service, not by the gateway.**
The stock routes forward the token's permission claims in the message's
`permissions` field; inventory omits `avgCostBase`, `valueBase`,
`unitCostBase` and `avgCostAfter` without `costs:read` (ADR-025). The gateway
neither adds nor strips them — one rule, in the service that owns the numbers.
The e2e asserts the same balance row with and without the permission.

**5. The item list carries a five-second in-process cache.**
`TtlCache` keyed by the parsed query; every write route clears it. This is
deliberately small: a distributed cache for a list would add a dependency and
an invalidation problem the milestone does not need, and clearing on write
means one process never serves its own stale row. The e2e proves both halves —
two identical reads share an answer, and an update is visible immediately.

**6. Permissions are the JWT claim, checked before the broker.**
`inventory:read` for reads, `inventory:adjust` for item and adjustment writes,
`procurement:read` for reads, `procurement:write` for documents and
`procurement:pay` for payments. An ADMIN token carries the whole catalogue
because auth resolves it that way — the guard reads claims, not roles.

**7. Payments accept the Idempotency-Key header.**
`POST /v1/supplier-payments` forwards the header into the message's
`idempotencyKey`, so the HTTP surface gets the replay behaviour ADR-029
already implements (same key + same body replays the first payment, a
different body is 409).

## Consequences

- Every domain route is one controller method and one contract message; a new
  RPC is a few lines, not a new client class.
- The OpenAPI document describes six tag groups with request examples on the
  write routes, which is what the Flutter client will generate from.
- The stock read routes are the first place where a permission changes the
  SHAPE of a response rather than allowing or denying it; that is deliberate
  and documented in 04-auth.md.
- M2.12's Kubernetes/CI work and M7's smoke script can drive this surface with
  plain HTTP and a token.
