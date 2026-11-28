# /v1 contract (OpenAPI)

The `/v1` contract is frozen on every merge. A `Contract check` GitHub Actions
job runs on every pull request that touches `docs/openapi/openapi.json` and
fails on a detected breaking change (see `.github/workflows/contract-check.yml`).
The machine-readable contract lives in `docs/openapi/openapi.json`.

This document describes the conventions every route follows: how pagination,
sorting and filtering work, the shared error envelope, the error-code catalog,
and the versioning and deprecation policy.

## Scope

`/v1` is the only public REST entry of bkdash. It is served by the gateway
(`apps/gateway`) and reflects exactly the routes the gateway exposes
(`apps/gateway/src/app.module.ts`). Every route is versioned under `/v1`;

- public identity routes (`/v1/auth/*`) are unauthenticated by design;
- every other route requires a bearer JWT (`authAccessToken`);
- roles and permissions narrow individual routes (`@Roles`, `@RequirePermissions`).

Not every internal RPC or service endpoint is in this contract. Only the
public gateway surface is frozen here; internal service-to-service calls live
outside this document.

## Conventions

### Paths

- kebab-case, plural nouns for collections: `/customers`, `/invoices`,
  `/purchase-invoices`, `/price-lists`, `/orders`, `/payments`, `/returns`,
  `/suppliers`, `/stock`, `/stock-adjustments`, `/items`, `/workers`,
  `/attendance`, `/wage-adjustments`, `/payroll`, `/equipment`, `/boms`,
  `/production-runs`, `/fuel-usage`, `/production-runs/reports`,
  `/accounts`, `/expense-categories`, `/expenses`, `/transfers`, `/reports`,
  `/dashboard`, `/me`, `/auth/*`, `/users/*`.
- A single resource is addressed by its id, e.g. `GET /customers/{customerId}`.
- Idempotent state transitions — `POST /invoices/{invoiceId}/confirm`,
  `POST /invoices/{invoiceId}/cancel` — require an `Idempotency-Key` header
  (at least 8 characters). Same key + same body returns the first answer; a
  different body with the same key returns `409` `key_conflict`.

### Request and response bodies

- Request bodies are JSON (`application/json`).
- Collection reads return a page object, not a bare array (see Pagination).
- Single-resource reads wrap the resource in a named field, e.g.
  `{ "customer": {...} }`, `{ "invoice": {...} }`. This keeps the contract
  stable when a read later adds metadata alongside the resource.
- Field semantics follow the existing contracts:
  - absence means "unchanged" and `null` means "cleared" for update bodies
    (the item-update convention used across customers, items, suppliers, etc.);
  - money fields are strings of unsigned or signed integers (`^-?\\d+$`),
    never floats.

### Money

All money fields are **strings of integers**, in the smallest currency unit
represented as a signed integer when signed. Examples: `"2000000"`,
`"-1500"`. Do not model them as numbers in the client: JSON numbers lose the
exact integer semantics and can round.

## Pagination

Every list endpoint returns a page object:

```json
{
  "items": [ ... ],
  "total": 123,
  "limit": 50,
  "offset": 0
}
```

- `limit` and `offset` are the only supported pagination parameters today.
- `limit` is capped at the service maximum (currently 200); values above the
  cap are clamped, not rejected.
- `offset` is zero-based.
- `total` is the count of matched records **before** pagination. Use
  `offset + items.length < total` to decide whether another page exists.
- Pages are stable for the duration of a single request; newly arriving data
  may appear on the next page.

Client rule: never assume `items.length` equals `limit` means "there is a
next page" — rely on `total`.

## Sorting

Today the only guaranteed sort is the default sort each list endpoint
documents. There is no generic `sort` query parameter on every endpoint yet.
If a list endpoint supports a specific sort, it documents it in its own
description here; do not assume any unspoken ordering.

Stable default orderings today (from the routes):
- customers: newest updated first;
- invoices: newest updated first;
- orders: newest updated first;
- payments/receipts: newest first;
- supplier payments: newest first;
- stock history: newest first;
- attendance: newest day first;
- payroll periods: newest first;
- production reports: per-run order (as returned by the service).

If you depend on a particular order, sort in the client or wait for an
explicit `?sort=` contract addition.

## Filtering

Filtering is the set of query parameters an endpoint exposes. There is no
generic search protocol; each list endpoint documents its own filters.

Common filter patterns used across endpoints:

- **text search** — `search` (string, trimmed, max length 120), matches on the
  fields the endpoint documents (often code, name, contact).
- **enumeration filters** — fields like `type`, `status`, `paymentStatus`,
  `deliveryStatus`, `currency`, `format` accept the documented enum values
  only.
- **id filters** — `customerId`, `orderId`, `itemId`, `priceListId`,
  `supplierId` accept a UUID.
- **date windows** — `from` / `to` as `YYYY-MM-DD` for statement and report
  endpoints.
- **limit / offset** — pagination parameters as above.

Unknown query parameters are rejected as `422` `invalid_query`. Unknown enum
values are rejected as `422` with a message naming the bad value.

Examples of real filter shapes:

- `GET /customers?search=Noor&type=WHOLESALE&status=ACTIVE&priceListId=...&includeMerged=true&limit=50&offset=0`
- `GET /invoices?customerId=...&status=CONFIRMED&paymentStatus=PARTIAL&limit=50&offset=0`
- `GET /customers/{customerId}/statement?currency=SYP&from=2026-01-01&to=2026-04-30&format=JSON`

## Error envelope

Every error response uses the same shape:

```json
{
  "message": "Human-readable message, in English",
  "reason": "machine_readable_reason_code"
}
```

- `message` is the human-readable text. For this contract it is English; the
  Arabic translation is documented in the error-code catalog below (and is
  intended for the Flutter app to display).
- `reason` is the stable machine key. Clients should branch on `reason`, not
  on `message` text or on HTTP status alone.

HTTP status still matters for flow control (retry, back off, re-authenticate),
but the exact business decision is modeled by `reason`.

### When errors look different

- Validation failures (bad body, bad query, bad header) use `400` or `422`
  with a `reason` that names the problem (`body_validation`, `query_validation`,
  `invalid_currency`, etc.).
- Authentication/authorization failures use `401` or `403` with reasons like
  `invalid_token`, `missing_token`, `forbidden`.
- Idempotency conflicts use `409` `key_conflict`.
- Rate-limited routes use `429` with reasons like `rate_limited` or
  `route_budget_spent`.
- Business-rule refusals (credit limit, no price, duplicate code, unknown item)
  use `409` or `422` with a reason that names the rule.

### Common reasons

These reasons appear in the catalog below and are the stable keys the Flutter
app should handle explicitly.

## Error-code catalog

Each entry: `reason` code, HTTP status, English message, Arabic message, and
the situation.

| reason | status | English message | Arabic message | notes |
|---|---|---|---|---|
| `missing_token` | 401 | Missing bearer token | لم يتم إرسال رمز الوصول | Unauthenticated route reached without a token. |
| `invalid_token` | 401 | Invalid or revoked access token | رمز الوصول غير صالح أو ملغى | Expired, malformed, or revoked JWT. |
| `expired_token` | 401 | Access token expired | انتهت صلاحية رمز الوصول | Use `/auth/refresh` before retrying. |
| `forbidden` | 403 | The caller does not have the required permission | ليس لدى المُتصل الصلاحية المطلوبة | Role or permission missing. |
| `body_validation` | 400 | Body failed schema validation | فشل جسم الطلب في التحقق | Field-level error; fix and retry literally. |
| `query_validation` | 400 | Query failed schema validation | فشل معاملات الاستعلام في التحقق | Fix query parameters and retry. |
| `header_validation` | 400 | A required header is missing or invalid | عنوان مطلوب مفقود أو غير صالح | E.g. missing `Idempotency-Key`. |
| `invalid_currency` | 422 | Invalid currency | عملة غير صالحة | Currency not in the allowed set. |
| `invalid_body` | 422 | Request body was invalid for business rules | جسم الطلب غير صالح لقاعدة تجارية | E.g. unknown item, no price, bad money. |
| `invalid_query` | 422 | A query parameter value is invalid | قيمة معامل استعلام غير صالحة | E.g. bad UUID, bad enum. |
| `duplicate_code` | 409 | The code is already used | الرمز مُستخدم بالفعل | Unique code (customer, supplier, item, price list, etc.). |
| `duplicate_email` | 409 | Email already registered | البريد الإلكتروني مسجّل بالفعل | Identity registration. |
| `duplicate_phone` | 409 | Phone already registered | رقم الهاتف مسجّل بالفعل | Identity registration. |
| `duplicate_user` | 409 | A user for this contact already exists | مستخدم لهذه القناة موجود بالفعل | Identity registration. |
| `key_conflict` | 409 | Idempotency key reused with a different body | إعادة استخدام مفتاح التكرار مع جسم مختلف | Idempotent operation. |
| `credit_limit_exceeded` | 409 | Credit limit exceeded | تجاوز حد الائتمان | Invoice confirm with exposure. |
| `state_conflict` | 409 | The document is not in a state that allows this action | المستند ليس في حالة تسمح بهذا الإجراء | Wrong invoice/order/return state. |
| `payments_allocated` | 409 | Payments are allocated to this document | مبالغ مُخصّصة لهذا المستند | Prevents cancel of an invoice with payments. |
| `returns_exist` | 409 | Returns exist for this document | إرجاعات موجودة لهذا المستند | Prevents cancel of an invoice with returns. |
| `exceeds_sold_quantity` | 422 | The return exceeds the sold quantity | الإرجاع يتجاوز الكمية المباعة | Return validation. |
| `missing_cost` | 422 | The item has no cost attached | للمنتج لا تكلفة مرفقة | Return validation. |
| `no_price_list` | 422 | No price list is assigned to the customer | لا توجد قائمة أسعار مخصّصة للعميل | Order/invoice creation. |
| `record_not_found` | 404 | No matching resource | لا يوجد مورد مطابق | Generic not-found reason. |
| `customer_not_found` | 404 | Customer not found | العميل غير موجود | Customer-specific not-found. |
| `item_not_found` | 404 | Item not found | الصنف غير موجود | Item-specific not-found. |
| `invoice_not_found` | 404 | Invoice not found | الفاتورة غير موجودة | Invoice-specific not-found. |
| `rate_limited` | 429 | Too many attempts, please try again later | تمّت العديد من المحاولات، حاول لاحقًا | Retryable. |
| `route_budget_spent` | 429 | Route budget spent for this window | نفدت ميزانية هذا المسار لهذه النافذة | Retryable, per-window. |
| `registration_budget_spent` | 429 | Registration budget spent for this window | نفدت ميزانية التسجيل لهذه النافذة | Retryable, per-window. |
| `internal_error` | 500 | An internal error occurred | حدث خطأ داخلي | Retry once, then contact support. |
| `service_unavailable` | 503 | A dependent service did not answer | خدمة معتمدة لم ترد | Retry with backoff; the gateway returns `503` for a dead broker. |

Status and reason are both stable. If a message needs to change wording, it
must not change the `reason` or the HTTP status, and it must keep the same
semantic meaning.

## Breaking changes

A breaking change for the `/v1` contract is any of:

- removing a path that existed before;
- removing a required request header, query parameter, or path parameter from
  an existing operation;
- removing a required property from a request body or response schema;
- changing a property type (e.g. string → number, object → primitive);
- adding a new required property to a request body schema;
- removing a documented response status from an existing operation.

Allowed, non-breaking changes include:

- adding a new optional request property;
- adding a new optional response property;
- adding a new path (new endpoint);
- adding a new response status (e.g. documenting a retryable 429 on a route
  that previously only returned 200/400/401);
- adding examples or descriptions.

The `Contract check` job enforces this automatically for the fields it can
detect statically (see `.github/workflows/contract-check.yml` and
`scripts/contract-diff.mjs`). For anything beyond that — for example a subtle
change in enum semantics — the change must be reviewed manually before merge
against this list.

## Versioning and deprecation policy

Today `docs/openapi/openapi.json` describes the `/v1` contract, version
`1.0.0` in the document `info.version`. This is the **contract version**, not
the application release version. The rule is:

- Within `/v1`, changes follow the breaking-change rules above. Non-breaking
  additions are allowed. Breaking changes within `/v1` are not released; they
  require a new major contract version and a migration plan for the client.
- A new major contract version (`/v2`, `/v3`, …) is introduced only when a
  breaking change is unavoidable. The old version remains served and documented
  until the client migration is complete.
- Deprecation of a path, endpoint, or field is announced by:
  1. adding a `deprecated: true` marker to the operation/schema in
     `docs/openapi/openapi.json`;
  2. documenting the replacement in this file and in the release notes;
  3. keeping the deprecated surface available for a stated period (minimum one
     release cycle, or a documented date), after which it may be removed only
     in a new major contract version.
- Removing a field, path, or status without a deprecation cycle is a breaking
  change and is not allowed inside `/v1`.

The client (Flutter) should be generated from `docs/openapi/openapi.json` and
should treat `deprecated` markers as a warning that the generated surface will
be removed in a future major version.

## Generating the Dart client

The `/v1` contract in `docs/openapi/openapi.json` can be used to generate a Dart client for the Flutter app.

### Recommended approach

Use `openapi-generator-cli` (the official OpenAPI Generator maintained by the OpenAPI Initiative):

```bash
# Install the generator (once)
npm install -g @openapitools/openapi-generator-cli

# Generate the Dart client
openapi-generator-cli generate \
  -i docs/openapi/openapi.json \
  -g dart-dio \
  -o client/generated/ \
  --additional-properties=pubName=bkdash_api,pubVersion=1.0.0
```

### Generated client structure

The generator creates:
- `lib/` — Dart API classes, models, and serialization
- `pubspec.yaml` — Flutter package dependencies
- `README.md` — Usage documentation

### Integration into Flutter

1. Add the generated package to your Flutter app's `pubspec.yaml`:
   ```yaml
   dependencies:
     bkdash_api:
       path: ../client/generated/
   ```

2. Run `flutter pub get` to install dependencies.

3. Use the generated API:
   ```dart
   import 'package:bkdash_api/api.dart';
   
   final api = DefaultApi(
     basePathOverride: 'https://api.example.com/v1',
   );
   
   // Login
   final otpRequest = OtpRequest(email: 'user@example.com');
   await api.requestOtp(otpRequest);
   
   final otpVerify = OtpVerify(email: 'user@example.com', code: '123456');
   final response = await api.verifyOtp(otpVerify);
   final accessToken = response.data?.accessToken;
   
   // Authenticated request
   final apiWithAuth = DefaultApi(
     basePathOverride: 'https://api.example.com/v1',
     apiClient: ApiClient(
       basePath: 'https://api.example.com/v1',
       authentication: HttpBearerAuth()..accessToken = accessToken,
     ),
   );
   ```

### Verification

After generating the client:
```bash
cd client/generated/
flutter pub get
flutter analyze
```

If `flutter analyze` passes with no errors, the generated client is valid Dart.

### Breaking changes and regeneration

When `docs/openapi/openapi.json` changes:
1. The `Contract check` CI workflow runs and fails if the change is breaking (see `.github/workflows/contract-check.yml` and `scripts/contract-diff.mjs`).
2. If the change is non-breaking, regenerate the client and test: does the Flutter app still build? Do existing API calls still work?
3. If the change is breaking (removed required field, removed path), the Flutter app must be updated to handle the change before the backend is deployed.

The client regeneration is part of the mobile release cycle, not the backend CI pipeline. The backend freezes the contract; the mobile team regenerates when they adopt the changes.

### Alternatives

- **openapi-generator** (community-maintained): Use the Docker image (`openapitools/openapi-generator-cli`) instead of npm. Same interface, same output.
- **Hand-written client**: Not recommended. The contract is 982 lines, 30+ endpoints, 50+ models. Manual maintenance will drift.
- **chopper** or **retrofit** with hand-written annotations: Requires maintaining Dart annotations in sync with `openapi.json`. Generator is simpler.

## Update workflow

- A developer changes a route or a schema in the gateway, and updates the
  corresponding `@Api*` annotations (and, where needed, the explicit schemas
  in this file's source of truth).
- The PR that changes the contract must regenerate or update
  `docs/openapi/openapi.json`. Today that file is the frozen contract; it is
  updated by hand from the route annotations where the generator hook is not
  yet automated, and will be automated once the generation step is hooked into
  CI (planned, deferred).
- The PR must pass `Contract check`. If the change is non-breaking by the list
  above, the diff job passes. If it is breaking, the PR must either be
  reworked into a non-breaking change within `/v1`, or be promoted to a new
  major contract version with a migration plan.
- On merge, the frozen contract in `docs/openapi/openapi.json` is updated to
  reflect the new state of `/v1`.
