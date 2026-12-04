# P0 gateway readiness — named models and a revalidatable `/v1/config`

Date: 2026-12-03. Covers the two gateway-side P0 gates (P0.1's remaining half and
P0.4's caching half) from the Flutter platform plan
(`bkdash_frontend/docs/platform/docs/tasks/p0.md`).

## P0.1 — every body is a named schema

### Before

`components.schemas` held `ErrorEnvelope` only. Every request and response body
was inline under its operation, so the generated Dart client would have
produced one anonymous class per endpoint for the same shapes — the exact
instability `P2.1` says it must not start on.

### What changed

| Piece | Change |
|---|---|
| `http/api-schema.ts`, `http/component-names.ts` | a `@bkdash/contracts` export keeps its name: `orderSnapshotSchema` → `OrderSnapshot` |
| `gateway.setup.ts` | `hoistInlineSchemas` moves every remaining inline body into `components.schemas`; a route's own composition is named `<operationId>_request` / `_response` (a documented failure keeps its status: `_409`); two operations with an identical shape share the first name |
| `openapi.generate.e2e-spec.ts` | derived bodies and responses are registered by their export name (`OrderGetResponse`, `OrderCancelMessageRequest`); a nested object equal to a contract export becomes a `$ref` to it (`OrderSnapshot`, `OrderLineSnapshot`), registering the component when no route returns it alone; then three gates: **zero inline bodies**, **zero dangling `$ref`s**, every body typed |
| `docs/openapi/openapi.json` | regenerated: **303** components — **254** named after a contract export, **49** a controller's own local schema — 65 request models and 144 response models, none inline |

### Gates

| Gate | Result |
|---|---|
| OpenAPI generation (the e2e generator) | 144 responses, 65 bodies documented, **0 skipped** |
| inline body count | **0** (the document is rejected above 0) |
| dangling `$ref` count | **0** (the document is rejected above 0) |
| `scripts/contract-diff.mjs` against `origin/main` | **OK: no breaking contract drift detected** — a `$ref` resolves to the same schema, so nothing a client reads changed |
| `npm test` | **614 passed**, 1 skipped (5 new in `config.controller.spec.ts`) |
| `npm run typecheck` / `npm run lint` | clean |

## P0.4 — `ETag` and `304` on `GET /v1/config`

The Flutter config client already sent `If-None-Match` and handled a `304`
(P1.3); the gateway never answered either. The route now sets a **strong ETag**
(the SHA-256 of the answer, base64url, 27 chars) and
`Cache-Control: public, max-age=0, must-revalidate`, and answers `304` with no
body when the caller's `If-None-Match` matches.

The ETag is the hash of the body rather than a version counter: a deployment
fact changes only with a release, so the answer is its own version.

**No `serverTime` in the body**, deliberately: a clock changes the ETag on
every request and defeats the conditional GET, and no task reads it yet. The
rest of P0.4's target shape (`currencyDecimals`, `otp{length,ttl}`,
`minAppVersion`, `latestAppVersion`, `featureFlags`, `support`) stays out for
the same reason the task itself gives — a field without a consumer is a field
that will drift. `auth.otpResendIntervalSeconds` (the resend cooldown) **is**
published, because `design/04` names its consumer.

## Not done here, and why

| Gate | Why it is not in this change |
|---|---|
| **P0.3** FX history (`GET /v1/exchange-rates` paged) | needs a new finance RPC handler; the current route (the "current rate") already answers the reading an entry screen needs |
| **P0.6** `GET /expenses`, `GET /transfers`, `exposure`, `receivables-aging` | each is a new service query + handler + schema, not a gateway route over an existing RPC |
| **P0.8** `DELETE /v1/me` | needs an anonymisation design that keeps the ledger intact and a session revocation path; it cannot be a gateway-only change |
| **P0.9** staging | infrastructure: a TLS origin, seeded accounts per role, deterministic OTP for test accounts, nightly reset |
| **P0.7** push | deferred by its own task line (needs ADR-006 and a provider) |

Each is a separate pull request, in the order above.
