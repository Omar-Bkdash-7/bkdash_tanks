# ADR-052 — The gateway route for a return's retry (M4.9.2)

Status: accepted (M4.9.2, follow-up of M4.9.1 / docs/tasks/m4.md M4.11's surface)
Depends on ADR-051 (the retry itself), ADR-031 (domain routes through one
request/reply door), ADR-015/016 (the gateway's security stack).

## Context

`sales.returns.retry` exists as an RPC (ADR-051) and nothing on the HTTP side
can call it: the gateway still exposes only inventory, procurement, production
and identity. The M4.11 milestone adds the whole staff surface at once; the
retry is the first sales route and the only one a failed restock actually
needs, so it is landed first, on the M2.11 pattern.

Two constraints decide the shape:

- every business route goes through `DOMAIN_RPC` — one generic request/reply
  channel whose message and reply are parsed against the contract on both
  sides (ADR-031), never a second client;
- a service refusal is not an HTTP error to invent: `throwRefusal` maps
  `{ ok: false, reason }` to 404 (`not_found`), 409 (a state clash) or 422 (a
  request that is acceptable in form but not as made).

## Decision

1. **`POST /v1/returns/:returnId/retry`, `sales:write`.** The route carries no
   body: the path already names the document, and the actor comes from the
   verified JWT (`actorOf`). It is `200`, not `201` — nothing is created; the
   document moves back to `PENDING` and an event is republished.

2. **Refusals keep their meanings.** `not_found` → 404, `not_failed` → 409
   (the reason was already in the shared conflict set), `nothing_to_restock` →
   422, explicitly listed now rather than relying on the unmapped fallback.
   A missing broker stays 503 and a contract violation stays 502, both from the
   client.

3. **The route's documentation is the OpenAPI document.** There is no static
   route table in this repository: `/docs` and `/docs-json` are generated from
   the controllers' decorators. The controller therefore carries the summary,
   the description of the guard and every status it can answer, and the e2e
   asserts the generated schema — the path, its tag, its security scheme and
   its response codes — so "documented" is checked, not assumed.

4. **The e2e proves the chain, not the status code.** The test seeds a
   confirmed return at `FAILED` in the sales database, calls the route with a
   real JWT, and then waits for the sales service's own republished
   `sales.return.confirmed.v1`, the inventory balance rising from 5 to 7 at the
   invoice line's cost, and the return reading `APPLIED`. A route that
   returned 200 without reaching the queue would fail it.

## Consequences

- The M4.11 controllers of the rest of the sales surface follow this file:
  `@Controller('returns')` with `sales:read` on reads and `sales:write` on
  writes, refusals through `throwRefusal`, contract schemas on both sides.
- `sales:read`-only tokens are refused at the guard (403) before any message is
  published — the e2e asserts the outbox is still empty afterwards.
- Nothing in the gateway knows what a return is beyond the contract: no
  database, no state, no retry policy of its own.
