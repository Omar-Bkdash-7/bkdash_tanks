# P0 — mobile-readiness gate audit: verification record

Date: 2026-12-04. Backend `main` at `eb46c3e`; audit branch
`docs/p0-gate-audit`. The gate definitions are the platform plan's
`docs/platform/docs/tasks/p0.md` (P0.1–P0.9).

The plan's first line says P0 work happens in the **backend repository** and
follows its conventions, verification record included. The frontend
`verification/` folder holds the P1/P2 records; this record stays next to the
backend code, commands and PRs it cites. P0.8's record follows the same rule.

This record answers one question per gate: **does the backend on `main` do
what the gate asks, and what is the evidence?** "Holds" means every build and
verify bullet is satisfied. "Partial" names the bullets that are not. P0.8 is
the exception: it is implemented on `feat/p0.8-account-deletion` and is
waiting in PR #45, because one task is one PR.

## Verdict

| gate | status | short reason |
| --- | --- | --- |
| P0.1 — generated, enforced OpenAPI | **partial** | 144 typed operations and the compatibility gate hold; only `ErrorEnvelope` is a named schema (P2.1 is blocked on that), OpenAPI lint fails, `Idempotency-Key` covers 13 of 81 mutations, and `servers` is one origin. |
| P0.2 — stable localisable errors | **partial** | catalogue, JSON export, correlation id and the docs table hold; validation issues have `path` + `message` but no `code`, no test enumerates the refusal reasons, and three production routes fall back to the uncatalogued `invalid`. |
| P0.3 — exchange-rate routes | **partial** | current rate + write exist; `/current` and paged history do not, and the customer-scoped rate question is still open. |
| P0.4 — config and version endpoint | **partial** | the bootstrap route is shipped; ETag, `serverTime`, OTP settings, app versions, feature flags, support and `currencyDecimals` are missing. |
| P0.5 — customer order hardening | **partial** | `/me` and the line-price guard exist; `provisioning`, the per-state `/me/*` matrix and the privileged order fields are not closed. |
| P0.6 — read models | **partial** | only the `barcode` filter landed; the expense/transfer lists, exposure, receivables aging and `/me` invoice/payment history are absent. |
| P0.7 — push channel | **not implemented** | no device registry or push provider. The gate is explicitly deferred/optional. |
| P0.8 — customer account deletion | **implemented in PR #45** | `DELETE /v1/me`, anonymisation, full session revocation, ledger retention and the two refusals are covered by unit, integration and e2e tests. |
| P0.9 — staging for mobile | **not started** | only the local `dev` overlay and the secret-free `prod-like` overlay exist; no stable staging origin, role accounts, deterministic OTP, nightly reset or runbook. |

The mobile plan can treat P0.8 as done once PR #45 merges. P0.1 and P0.2 are
close enough that the remaining bullets are small, bounded fixes. P0.3–P0.6
still have real product gaps, and P0.9 still blocks every verification that
says "run it against staging".

## P0.1 — generated, enforced OpenAPI contract

### What holds

- `npm run openapi:generate` passes. The generated document has **110 paths
  and 144 operations**; the generator refuses an operation without a response
  model, a request body without a model, or an operation without
  `x-permission` / the 400/429/500/503 envelope. It wrote 65 request bodies
  and reported 0 skipped (the M7.9 record has the same counts:
  `docs/tasks/verification/m7.9-verification.md`).
- A direct audit of `docs/openapi/openapi.json` found **0 bare-object request
  bodies** and **0 success responses without a schema**. Every operation
  carries `x-permission`; the shared `ErrorEnvelope` component exists. The
  bodies are inline, not named components (see below).
- The contract is git-tracked at `docs/openapi/openapi.json`, and
  `.github/workflows/contract-check.yml` runs both the freshness gate and the
  compatibility gate. `scripts/contract-diff.mjs` is ESM, uses
  `node:fs/promises`, and resolves `$ref`s against each side's own document.
- **The compatibility gate bites.** Removing one required response property
  from a temporary copy made
  `node scripts/contract-diff.mjs --base base.json --head head.json` exit
  **2** with a list of `required property removed` drifts. The workflow's
  trigger paths include the contract, the error catalog and the gateway
  sources.
- Money and quantity fields are decimal strings with `pattern`s (for example
  `^\d{1,16}(\.\d{1,2})?$`); `docs/api/openapi.md` no longer describes
  integer minor units.
- The gateway has 145 controller route methods; the contract has 144
  operations. The difference is `AppController_identity` (`GET /v1`), the
  service-identity canary that is deliberately outside the `/v1/*` client
  surface.

### What does not hold

- **Only one model is a named component.** `components.schemas` contains
  exactly `ErrorEnvelope`; every other request and response body is inline
  under its path. The frontend's P2.1 is explicitly blocked on named schemas
  (`docs/platform/docs/tasks/p2.md`), because generating a client from inline
  bodies yields one anonymous class per endpoint. This is a P0.1 follow-up,
  not a cosmetic one: P2.1 cannot start until the DTOs have stable names.
- **The document does not pass an OpenAPI linter.** On 2026-12-04,
  `npx @redocly/cli@2.87.0 lint docs/openapi/openapi.json` reported
  **32 errors**:
  - 29 × `security-defined: There is no 'bearer' security scheme defined`.
    Six `@ApiBearerAuth()` decorators in `reports.controller.ts`,
    `production-reports.controller.ts` and `production.controller.ts` default
    to the scheme name `bearer`, while the document defines
    `authAccessToken`. The operations therefore publish a security
    requirement the document cannot resolve.
  - 3 × `operation-summary` on `GET /v1/fuel-usage/{usageId}`,
    `POST /v1/production-runs/{runId}/cancel` and
    `POST /v1/production-runs/{runId}/start`.
  - Warnings (10) include the localhost `servers` URL, no `license`, and
    response examples that do not match their schema (the `GET
    /v1/stock/balances` example omits `lastMovementAt`).
- **`Idempotency-Key` is not on every state transition.** It is documented on
  13 operations, all in sales/finance (orders, invoices, payments, returns,
  supplier payments, `/me` orders). The other 68 mutating operations — among
  them production runs, purchase invoices, stock adjustments, payroll,
  customers, suppliers, expenses, transfers and exchange rates — neither
  document the header nor wire it in the controller. The P0.1 bullet says
  "on state transitions", not "on the sales money documents".
- **`servers` is one generation-time origin**, not a per-environment list.
  `GATEWAY_PUBLIC_URL` replaces the localhost default when the document is
  generated; the committed file has one `http://localhost:3000` entry.
- The generator's route-count assertion is `operationCount > 100`, not
  "equals the gateway route count". The count was verified separately for
  this audit, but it is not a gate that will catch a new undocumented route
  on its own.

## P0.2 — stable, localisable error codes

### What holds

- `libs/common/src/errors/error-catalog.ts` is the table of record; the
  generated `docs/openapi/error-codes.json` carries **95 codes** with
  `status`, `en` and `ar`.
- `npx vitest run libs/common/src/errors` passes (2 tests). The catalog spec
  checks every code has a real status and both messages, and that the table in
  `docs/api/openapi.md` is exactly the catalog — no undocumented code, no
  unhandled documented code, no status mismatch.
- Every unhandled error flows through `AllExceptionsFilter` and gets the
  `{ code, message, details, correlationId }` envelope; the correlation
  middleware also sets `x-correlation-id` on the response. The OpenAPI
  `ErrorEnvelope` component has examples.
- `npm run errors:generate` passes and the contract-check workflow fails when
  `error-codes.json` is stale.

### What does not hold

- **No test enumerates the refusal reasons.** The catalog spec only compares
  the catalog with the doc table. The contracts contain 83 `reason: z.enum([…])`
  declarations, and the gateway forwards `response.reason` from those RPC
  replies into `throwRefusal`; a reason added to a contract but forgotten in
  the catalog is not caught by any test today.
- **Validation issues do not carry a code.** `ZodValidationPipe` emits
  `{ path, message }`; P0.2 asks for `path` + `code` per field (and the docs
  currently document `{ path, message }`). The HTTP status and the source
  code (`body_validation`, …) are correct; only the per-field discriminator is
  missing.
- **Three production routes use an uncatalogued fallback.**
  `equipment create`, `bom create` and `fuel create` call
  `throwRefusal(response.reason ?? 'invalid')`. `invalid` is not in the
  catalog, so an undefined reason would reach the client as a 422 with a code
  the app cannot translate. The typed contract replies always carry a reason,
  so this is a defensive fallback, but it is exactly the kind of hole the
  gate's enumeration test is meant to close.

## P0.3 — exchange-rate routes

`apps/gateway/src/finance/exchange-rates.controller.ts` exposes exactly two
operations:

- `GET /v1/exchange-rates` — the current official rate per currency
  (`finance:read`);
- `POST /v1/exchange-rates` — a new row (`rates:write`, effective date, note).

The deviation warning exists, but it is the `X-Rate-Deviation-Warning`
response header set by `RateDeviationInterceptor` on money documents that
carry `currency` + `fxRate` (orders, invoices, payments), not on these
routes.

There is no `GET /v1/exchange-rates/current` and no paged history. The
customer question is still open: a signed-in customer holds no `finance:read`,
so the app cannot read the official rate to fill `fxRate` for a non-base
currency order. The current `/me/orders` body still accepts a client-supplied
`fxRate` (see P0.5), which is the workaround the task warns about rather than a
settled answer.

## P0.4 — app configuration and version endpoint

`GET /v1/config` is public and returns `apiVersion`, `contractVersion`,
`baseCurrency`, `secondaryCurrency`, `currencies[2]`, `factoryTimezone`,
`money{amountDecimals, priceDecimals, quantityDecimals}`,
`pagination{defaultLimit, maxLimit}`, `auth{accessTokenTtlSeconds}` and the
order state matrix (`orderStates`). The currency pair, time zone and access
token lifetime come from configuration; the money scales and pagination limits
are literals in the controller (they match the contract, but the gate says
"values come from configuration, never hard-coded").

The target shape in the gate is not there yet:

- no `ETag` / `304`;
- no `serverTime`;
- no `otp{length, resendCooldownSeconds, ttlSeconds}` (the auth service reads
  `AUTH_OTP_*`, but the gateway does not expose them);
- no `minAppVersion{customer, staff}` / `latestAppVersion`;
- no `featureFlags`;
- no `support{phone, email}`;
- no per-currency `currencyDecimals` (the document has `currencies` but not
  the decimals map).

There is also no ETag/304 test. The task says to decide which fields have a
consumer before adding them; the audit records the gap, not a reason to add
all of them blindly.

## P0.5 — customer order hardening and account-state clarity

### What holds

- `GET /v1/me` returns `{ user, customer | null }`; `customer` is `null` for
  a signed-in user with no sales record, and the scoped routes answer `404`
  (covered by `apps/gateway/test/sales-routes.e2e-spec.ts`).
- A manual line `unitPrice` on `/me/orders` is refused with `403` unless the
  caller holds `sales:override-price`; the e2e sends `unitPrice: '1'` and
  expects `403`.
- The order state matrix is published in `GET /v1/config` (`orderStates`), so
  the app can render customer/staff actions per status.

### What does not hold

- **`provisioning` is missing.** The response is `{ user, customer }`, with no
  `PENDING | READY` field. The app has to infer readiness from `customer ===
  null`, which does not distinguish "not provisioned" from "provisioning in
  progress".
- **The per-state `/me/*` matrix is missing.** The docs describe the order
  state matrix, but not which `/me/*` calls succeed and which refusal code
  they return for `PENDING_APPROVAL`, `ACTIVE` and `BLOCKED` customers.
- **The privileged order fields are not ignored.** `createOrderBodySchema`
  omits only `actor`, `source`, `customerId` and `idempotencyKey`. It still
  accepts `fxRate`, `orderDate`, `discountAmount`, `taxAmount`,
  `deliveryFee` and `internalNote`, and `apps/sales/src/orders/order.service.ts`
  writes those values into the order (`orderDate`, `deliveryFee`,
  `discountAmount`, `taxAmount`, `internalNote`; `fxRate` feeds `totalBase`).
  A CUSTOMER_APP caller can therefore set their own discount, tax, delivery
  fee, internal note and order date, and can choose the conversion rate. Only
  the line `unitPrice` path is guarded. This is the highest-risk gap in the
  audit.

## P0.6 — read models the apps need

`GET /v1/items` accepts the `barcode` filter, so the one bullet already
recorded as done still holds. The rest is absent:

- `GET /v1/expenses` — the controller has create + `GET :expenseId` only;
- `GET /v1/transfers` — create + `GET :transferId` only;
- `GET /v1/customers/:id/exposure` — the dashboard computes exposure through
  an internal sales RPC, but there is no public customer route;
- `GET /v1/reports/receivables-aging` — `reports.controller.ts` has
  profit-loss, cash-flow, expenses and tank-cost only;
- `GET /v1/me/invoices` and `GET /v1/me/payments` — no such routes.

The consequence in the task still stands: the finance screens must wait for
the lists, and the customer app has no invoice/payment history.

## P0.7 — push notification channel

No `/v1/devices` route, no device registry model, and no push provider or
sender exist. The gate is marked deferred/optional in the plan, so this is a
recorded non-start rather than a regression.

## P0.8 — customer account deletion

Implemented on `feat/p0.8-account-deletion`, PR
[#45](https://github.com/Omar-Bkdash-7/bkdash_tanks_backend/pull/45). The
full evidence is `docs/tasks/verification/p0.8-verification.md` on that
branch; the summary:

- `DELETE /v1/me` runs the sales eligibility check first, then the auth
  erasure; the response is `200 { ok: true }`.
- A non-zero ledger sum in any currency is `409 balance_not_zero`; an order in
  `DRAFT`, `REQUESTED`, `CONFIRMED` or `PARTIALLY_INVOICED` is
  `409 open_orders`; STAFF/ADMIN self-deletion is `403 account_not_deletable`;
  an unknown user stays `404`.
- Auth anonymises the user in place, revokes every session, scrubs the
  refresh-token IP/user-agent/device fields and the historical audit emails,
  writes an `ACCOUNT_DELETED` audit row and publishes `auth.user.deleted.v1` in
  one transaction. Sales anonymises the customer master row from the event;
  the ledger, orders, invoices, payments, returns and document snapshots are
  untouched.
- Tests: 620 unit tests pass (1 skipped); the sales integration spec has 5
  tests on real Postgres; the gateway e2e has 6 tests against real auth +
  sales + Postgres ×2 + RabbitMQ + Redis, including both refusals, the
  no-customer case and the STAFF 403.
- CI on the PR: lint/typecheck, unit, the three integration shards, build,
  contract freshness, CodeQL, npm audit, boot smoke and kustomize pass.
  Gitleaks flagged the synthetic e2e OTP pepper and was fixed by allowlisting
  that fixture (`63b8fbb`). Trivy flagged the `tar` bundled with npm in the
  runtime base; `c06fdf6` removes the unused npm/npx/corepack CLI from the
  runtime stage and the Trivy job now passes. The deploy smoke was still
  running when this record was written; the earlier commit had passed it.

## P0.9 — staging environment for mobile

`deploy/k8s/overlays` has `dev` and `prod-like` only. `dev` is the local kind
cluster; its HTTPRoute host is `bkdash.localtest.me`, which resolves to
127.0.0.1, and its only seeded account is the ADMIN used by the acceptance
walks. There is no stable public HTTPS origin, no account per role, no
deterministic OTP retrieval for test accounts, no nightly reset and no
staging runbook. Every task that says "verify against staging" is still
blocked, exactly as the gate's status note says.

## Commands run for this audit

| command | result |
| --- | --- |
| `npm run typecheck` | pass, exit 0 |
| `npm run lint` | pass, 0 errors |
| `npm test` | 81 files passed / 1 skipped; 609 tests passed / 1 skipped (the P0.8 branch adds one file and 11 tests: 620/1) |
| `npm run openapi:generate` | pass; 144 operations, 65 request bodies, 0 skipped |
| `npm run errors:generate` | pass; 95 codes written |
| `npx vitest run libs/common/src/errors` | pass, 2 tests |
| `node scripts/openapi-route-schemas.mjs` | 145 routes, 131 mapped, 14 skipped (the skipped set is route-model derivation, not contract operations) |
| `npx @redocly/cli@2.87.0 lint docs/openapi/openapi.json` | **fail**, 32 errors (29 security-defined, 3 operation-summary) |
| `node scripts/contract-diff.mjs` against a copy with one required field removed | exit **2**, breaking drift reported |
| P0.8 container suites | sales integration 5/5; gateway e2e 6/6 (real Postgres ×2, RabbitMQ, Redis) |

The unit, contract and lint gates ran on the Linux side of the WSL host
(Node 24.21.0). The container-backed P0.8 suites ran through the Windows Node
against Docker Desktop because this WSL distro's Docker socket was not
accepting connections; the same source and commands were used.

## Not checked

- **No mobile client was run against these routes.** The audit checks the
  backend contract, tests and generated documents; Flutter rendering, offline
  behaviour and client-side error handling are outside it.
- **Nothing was verified against a deployed staging origin**, because P0.9
  has not created one. The `dev` overlay was inspected, not exercised.
- **Push delivery (P0.7) was not exercised**, because no device registry or
  sender exists.
- **The final P0.8 deploy smoke was still running** when this record was
  written; the previous commit's run passed, and the job is the only one not
  recorded green here.
- **Load, latency and rate-limit behaviour were not re-measured**; the M7
  verification records remain the evidence for those.
- **Arabic error copy was checked for presence, not for translation quality.**

## Next work this audit points at

1. P0.1: name every request/response model in `components.schemas` (the
   P2.1 unblocker), change the six `@ApiBearerAuth()` decorators to
   `@ApiBearerAuth('authAccessToken')`, add the three missing summaries, and
   decide the per-environment `servers` list. Add `Idempotency-Key` to the
   remaining state transitions or narrow the gate's wording.
2. P0.2: add `code` to the validation issue objects, catalogue (or remove)
   the `invalid` fallback, and add a test that walks every contract
   `reason: z.enum([…])` into the catalog.
3. P0.5: strip the privileged order fields at the customer route (or refuse
   them), settle the `fxRate` question with P0.3, and add `provisioning` plus
   the per-state `/me/*` table.
4. P0.3/P0.4/P0.6: the routes and fields listed above, each with its e2e and
   OpenAPI update.
5. P0.9: the staging environment is the prerequisite for the remaining
   "verify against staging" tasks; it is not a code change inside the gateway.
