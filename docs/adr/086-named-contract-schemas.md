# ADR-086: Named contract schemas derived from the contract exports

**Status:** Accepted

**Date:** 2026-12-04

**Context**

`docs/openapi/openapi.json` documents 144 operations, and until now
`components.schemas` held exactly one entry: `ErrorEnvelope`. Every request
body and every success response was written inline under its own path, because
the generator converts the zod schema of the operation that uses it and stops
there.

That is a real defect for the client, not a cosmetic one. A client generator
opening `POST /v1/orders` and `GET /v1/orders` finds two structurally identical
inline objects and emits two unrelated classes for them (`OrdersCreateResponse`
and `OrdersListResponse`, or worse, anonymous per-endpoint types). The mobile
program's P2.1 task is blocked on the DTOs having stable names it can generate
a client from, and P2.2/P2.4/P2.7/P2.8 inherit that block.

The constraint that makes this awkward: the names must be stable across
generations and meaningful to both repositories. A counter (`Schema1`,
`Schema2`) satisfies neither — it changes whenever a route is added in the
middle of the document, and it tells the app nothing.

**Decision**

Derive the component name from the CONTRACT export that the route already
validates its body or reply with, and hoist the model during generation:

- `orderCreateMessageSchema` → `OrderCreateRequest` (the RPC word `Message` is
  not part of what a client sends);
- `orderCreateResponseSchema` → `OrderCreateResponse`;
- `financeProfitLossReportSchema` → `FinanceProfitLossReport` (a name that
  already says "this is the answer" is kept as it is);
- a hand-written `@ApiResponse` with no export falls back to the operation id:
  `OrdersController_create` → `OrdersCreateResponse`.

The registry deduplicates a shape seen twice under the same name, and moves a
DIFFERENT shape that wants a taken name to the operation-derived fallback with
a numeric suffix. The generator then asserts three things and fails otherwise:
every request body and success response is a `$ref`, every `$ref` resolves, and
the documented operations are exactly the gateway's routes (minus the `GET /v1`
identity canary).

Naming is a property of the contract export, so it follows the service's own
vocabulary. It does not follow the URL: renaming a route does not rename a
DTO, and moving a route does not either.

**Consequences**

- P2.1 is unblocked: the generated Dart client gets one class per DTO, shared
  across the endpoints that use it.
- A new route cannot ship without a named request/response model: generation
  fails with the operation named. That is intentional — a missing model is
  caught at build time instead of in the app.
- The contract file grows by 141 components and every operation body shrinks
  to a `$ref`. The total file is slightly larger; the reviewable diff is
  smaller, because changing one DTO now shows up once.
- Two routes that mask one contract schema differently (`.omit()` with
  different keys) produce two components. That is honest: they really are two
  request shapes, and the app should see both.
- `components.schemas` becomes the place to look for a DTO. A hand-written
  `@ApiResponse` that does not match its operation's schema still wins, and is
  now visible as a component rather than buried in a path.
- The name is coupled to the contract export name. Renaming an export renames
  a component and is therefore a client-visible change; it belongs in the
  contract diff review, exactly like a field rename.

**Alternatives rejected**

- **A hand-kept `components.schemas` block.** It drifts from the zod schemas
  by construction, and the project's rule is that the contract is generated.
- **Numeric or path-derived names.** Unstable across insertions, and
  path-derived names (`PostV1OrdersResponse`) encode a URL the app should not
  care about.
- **Hoisting nested objects too.** Nested shapes take their parent's name plus
  the property in every mainstream Dart generator, so hoisting them would add
  components without removing a single anonymous class. Only the top-level
  body and response are hoisted.
