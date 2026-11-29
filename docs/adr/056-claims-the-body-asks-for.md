# ADR-056 — A privilege the body asks for is checked at the gateway, by the body

**Status:** accepted (M4.11 follow-up)
**Context:** Two sales privileges are not about a route:

- `sales:override-price` — a line whose `unitPrice` the caller writes by hand
  instead of the customer's price list;
- `sales:override-credit` — `overrideCredit: true` on an invoice confirmation
  overruling the credit limit.

Both travelled inside ordinary `POST /v1/orders`, `POST /v1/invoices` and
`POST /v1/invoices/:id/confirm` bodies, guarded only by `sales:write`. So any
seller could price a carton at one lira, or push a customer past their limit.
The design already said the gateway decides these (08-sales.md rules 1 and 2,
and the contracts' own comments) — the code did not.

The options were:

1. **Check inside the service.** The pricing function would have to know the
   claims, and the invoices service would grow a second authorization model
   beside the gateway's — two places to keep in agreement (ADR-030 keeps the
   decisions in one).
2. **Split the routes.** `POST /v1/orders/with-price` — a second shape for the
   same document, and the documentation would have to say when to use each.
3. **Check the body at the gateway**, where the body is already validated.

**Decision:** option 3. `assertClaim(claims, permission, what)` in
`apps/gateway/src/auth/claim-checks.ts` throws `403 Forbidden` with the
permission's name when the body asks for a privilege the token lacks. It runs
before the RPC:

| body | claim |
| --- | --- |
| any order line with `unitPrice` | `sales:override-price` |
| any direct invoice line with `unitPrice` | `sales:override-price` |
| `overrideCredit: true` on confirm | `sales:override-credit` |

The check is conditional on the body, so an ordinary write keeps working with
`sales:write` alone: the claim is only required when the document asks for the
privilege, never merely because the route can carry it.

**Consequences**

- The service still receives `permissions`, but for the one thing it *shapes*
  rather than authorizes — nulling `cogsBase`/`unitCostBase` without
  `costs:read` (ADR-025). Authorization stays a gateway question.
- A 403 names the missing permission, so a seller learns what to ask for
  instead of seeing a generic refusal.
- `POST /v1/payments/cash-sale` takes no line prices and no override flag, so
  it is not an exception to this rule; if it ever accepts either, it must call
  the same helper.
- Difference-in-kind to watch: a *discount* (`discountAmount`) is still plain
  `sales:write`. It reduces the line's total, not its unit price, and the
  catalog offers no claim for it — if the business wants one, it gets its own
  check here, not a silent assumption.
