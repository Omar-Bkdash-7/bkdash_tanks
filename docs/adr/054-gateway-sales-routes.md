# ADR-054 — The staff sales routes (M4.11, first slice)

Status: accepted (M4.11 part 1; the `/me/*` customer routes are part 2)
Depends on ADR-031 (the one domain RPC door), ADR-025 (cost visibility shaped by
the service that owns the numbers), ADR-045 to ADR-053 (the sales services).

## Context

M4.11 opens the sales surface over HTTP. The services are complete: customers,
price lists, orders, invoices, payments, returns and the reports all exist as
RPCs with strict contracts, and the gateway already forwards inventory,
procurement and production through one `DOMAIN_RPC` door whose request and reply
are parsed against those contracts (ADR-031).

Two decisions were open: how the HTTP bodies relate to the message schemas, and
where the `costs:read` rule lives.

The milestone also asks for `/v1/me/*` — the customer app — which needs two
capabilities the services do not have yet: resolving "the customer of this
authenticated user" (`customers.me`) and a catalogue that joins the customer's
prices with inventory availability. Those are new service work, not routing, so
they are a separate slice; this ADR covers the staff half.

## Decision

1. **An HTTP body is the RPC message minus what the gateway owns.** Each
   controller derives its schema with `.omit({ actor: true, ... })` from the
   contract itself rather than repeating the fields: the actor comes from the
   verified JWT, the path owns the id, `Idempotency-Key` is a header, and the
   staff order route sets `source: 'STAFF'` because `/v1/me/orders` is what
   writes `CUSTOMER_APP`. A route can therefore never be more permissive than
   the message it forwards, and a contract change cannot drift from the route.

2. **The permissions stay the gateway's, the shaping stays the service's.** The
   gateway checks the claim (`sales:read`, `sales:write`, `sales:pay`,
   `sales:override-price`, `sales:override-credit`) and forwards the claim list
   in the message's `permissions`; sales decides what that means. This is
   ADR-025's rule unchanged: one place knows what a cost is.

3. **`costs:read` nulls the costs, it does not hide a document.** In every
   invoice answer (`cogsBase` and each line's `unitCostBase`) the fields are
   present but `null` without the claim. The contract keeps them required-and-
   nullable, so a client cannot tell "hidden" from "not computed yet" by a
   missing key, and the selling prices the customer sees (`unitPrice`,
   `lineTotal`, `total`) are never touched.

4. **State transitions need their key.** `POST /v1/invoices/:id/confirm`,
   `/cancel` and `POST /v1/returns` require an `Idempotency-Key` header (400
   when missing, not a silent unkeyed write); the receipt routes accept it
   optionally, because a payment without a key is a legitimate one-off, and
   `POST /v1/payments/cash-sale` requires it because it writes two documents.

5. **Refusals keep the M2.11 mapping.** `throwRefusal`: 404 for a missing row,
   409 for a state/version/key clash, 422 for "acceptable in form, not as
   made". The routes add no status of their own; the two client errors the
   gateway does own (a missing key) are 400.

6. **The documentation is the OpenAPI document, and it is tested.** Every
   controller carries the tag of its domain, the summary, the description of
   the rules (`costs:read`, the key, the inventory answer arriving later) and
   the responses it can produce. The e2e reads `/docs-json` and asserts the
   paths and tags, so "documented" is checked rather than assumed.

7. **One route group per file, one class per resource** — `CustomersController`,
   `PriceListsController`, `OrdersController`, `InvoicesController`,
   `SalesPaymentsController`, `ReturnsController` — matching the procurement
   and production layout, so the gateway stays a map of the domains.

## Consequences

- A new sales RPC needs a controller method and nothing else: no schema copy,
  no client, no state.
- The invoice snapshot gained a second parameter (`costsVisible`), defaulting to
  visible, so every internal caller (the saga, the counter sale) is unchanged
  and only the routes that carry claims narrow it.
- `/v1/me/*` remains: it needs `sales.customers.me` and a catalogue read that
  joins prices with availability. The controllers here are the pattern it
  follows, and the `customerId` hard scope the services already accept
  (`not_found`, never "forbidden") is the isolation it will rely on.
