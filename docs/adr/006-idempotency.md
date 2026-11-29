# ADR-006: libs/idempotency — the HTTP Idempotency Interceptor over the shared `idempotency_keys` table (M0.9.2)

## Status

Accepted

## Context

M0.9.2 introduces `@bkdash/idempotency`, the HTTP idempotency guard every
write-instituting service rides on (procurement, sales, HR, finance per
`docs/design/03-common-tables.md`). The contract is fixed by
`docs/design/16-libs.md` ("HTTP idempotency"): the `Idempotency-Key` header,
scope = userId + route path, a canonical request hash, insert-first, expired
keys treated as absent, 422 on a hash mismatch, 409 while a request is in
progress, replay of a completed response, the real status code and body
stored, the key removed on a non-2xx result, and 24-hour expiry. The table of
record (`idempotency_keys` — scope/key/request_hash/status/response_code/
response_body/created_at/expires_at, PK `(scope, key)`) was created by the
M0.6 migration this repository already deploys.

The design leaves implementation-shape choices open — how the claim is a
single atomic statement, how a replay forces the ORIGINAL status code after
Nest has already applied the route's own, where the real code comes from, and
what non-2xx deletion may cost. They are recorded here because every M1
service that retries a payment or an invoice needs the same answer.

## Decisions

### 1. Configuration surface: `new IdempotencyInterceptor({ client, ttlHours?, subjectOf? })` — no Nest module

The interceptor is instantiated by the caller and attached per-route
(`@UseInterceptors(instance)`), the same shape as `OutboxService`/A money's
constructor wiring:

```ts
const idempotent = new IdempotencyInterceptor({
  client: prisma, // satisfies IdempotencyStoreClient structurally
});

@UseInterceptors(idempotent)
@Post()
create() { … }
```

- **The database client is structural** — `IdempotencyStoreClient` =
  `{ $queryRawUnsafe, $executeRawUnsafe }` (ADR-002 §7 / ADR-004 §1
  precedent; a shared lib cannot import a per-service generated Prisma
  client). `PrismaService` satisfies it without an adapter.
- `ttlHours` defaults to 24 (16-libs.md: "keys expire after 24 hours") and
  must be a positive integer — validated in the constructor (like the money
  configurator) so a config typo fails at boot, not mid-request.
- `subjectOf(request)` extracts the userId for the scope; the default reads
  the identity auth guards attach to `request.user` (`id` → `sub` →
  `userId`, or a bare string), else `anonymous`. Services with a custom
  identity type override it in one place.
- One interceptor instance is stateless apart from the config — the DB is
  the only shared state, so an instance is freely shareable across routes of
  a service.

### 2. The claim is ONE statement: `INSERT … ON CONFLICT … DO UPDATE … WHERE expires_at <= now()`

"Inserts the IN_PROGRESS row first and maps a unique violation to the
existing record" is implemented as a single round-trip rather than
select-then-insert:

```sql
INSERT INTO idempotency_keys ("scope", "key", "request_hash", "expires_at")
VALUES ($1, $2, $3, $4::timestamptz)
ON CONFLICT ("scope", "key") DO UPDATE SET
  request_hash = EXCLUDED.request_hash,
  status = 'IN_PROGRESS',
  response_code = NULL,
  response_body = NULL,
  created_at = now(),
  expires_at = EXCLUDED.expires_at
WHERE idempotency_keys.expires_at <= now()
```

- `rowCount = 1` ⇒ this caller OWNS the key — a fresh insert OR an **atomic
  take-over of an expired row** (the conflict clause only fires when the
  row's `expires_at <= now()`, which is exactly "expired keys count as
  absent"; Postgres serializes competing take-overs on the row lock, so of
  two concurrent claims of the same expired key exactly one wins).
- `rowCount = 0` ⇒ a live row (IN_PROGRESS or COMPLETED, not expired) holds
  the key — the caller then maps the 422 / 409 / replay rules.
- The take-over RESETS the row to a blank claim for the new request (new
  hash, IN_PROGRESS, cleared response fields). The `expiresAt` value is
  computed in JS (`now + ttlHours`) and bound as an ISO string — the expiry
  is a cell of the claim, not a server-side `now() + interval`, so tests and
  callers can move it deterministically.

### 3. Expiry is a live filter on every read, and the record mapping is explicit

- `readLive` selects with `AND expires_at > now()` — an expired row is
  invisible for mapping even inside the microsecond window between a failed
  claim and the read, which makes "expired counts as absent" hold for the
  409/replay rules too, not only for the take-over.
- Columns are snake_case and mapped explicitly (`request_hash`,
  `response_code`, …) — the 02-conventions raw-SQL row rule, hence the
  store's own typed `IdempotencyRecord`.
- `complete()`'s UPDATE carries a defensive WHERE: `request_hash = $5 AND
  status = 'IN_PROGRESS' AND expires_at > now()` — a zombie owner that came
  back past its own expiry cannot overwrite a newer claimant's progress,
  and a completed response can never be rewritten.

### 4. Replay needs no metadata: the interceptor's `response.status()` wins over Nest's pre-set route status

Nest applies the ROUTE's own status (the `201` default for POST, or
`@HttpCode`) to the response BEFORE the interceptor chain runs
(`router-execution-context` pre-sets `httpStatusCode`). The interceptor's
later `response.status(code)` still wins — the framework's trailing
"apply the metadata status" step never re-runs with a handler result for an
interceptor-returned observable. This was verified **empirically with a
throwaway probe against real supertest routes (POST 201 and GET 200), since
deleted**: replaying a stored 201 with plain `response.status(201)` +
`return of(storedBody)` yields a 201 response, and Nest's metadata need not
be read at all (no `Reflect` / `HTTP_CODE_METADATA` access).

So the replay path is:

```ts
response.status(record.responseCode ?? 200);
return of(record.responseBody);
```

A 422/409 conflict is thrown as `UnprocessableEntityException` /
`ConflictException` — the global AllExceptionsFilter gives the error
envelope (`VALIDATION_FAILED` / `CONFLICT`) for free.

### 5. The REAL status code is read off the response after the handler settles

On the claimed (executed) path the interceptor awaits
`lastValueFrom(next.handle(), { defaultValue: undefined })` and then reads
`response.statusCode`:

- Nest pre-applied the route's own status before the chain; the handler may
  have replaced it; after the handler resolves, `response.statusCode` IS
  the code the outgoing response will carry. Recording anything else would
  store a lie and replay the wrong status.
- Non-numeric / missing statuses fall back to 200.
- 2xx ⇒ `complete()` with that code and the emitted value (`undefined`
  bodies — e.g. an EMPTY handler for a controller returning nothing — store
  as JSON `null` and replay as `null`).
- ≥ 3xx resolved values (a controller wrote its own failure status and
  still returned) ⇒ `discard()` the claim AND still let the value flow —
  the client's retry gets a fresh execution; this response is not silenced.
- The handler threw ⇒ `discard()` then rethrow: without a completion there
  is nothing to replay, so the claim must go for a client retry to execute
  again. The domain error wins; if the delete itself fails the error is
  swallowed (a stranded claim expires within the TTL).

### 6. Non-2xx deletion and the one honest window it opens

16-libs.md: "a non-2xx result deletes the key so the client can retry" —
`DELETE … WHERE scope/key AND status = 'IN_PROGRESS'` keeps COMPLETED rows
irreversible. The known consequence, accepted at interceptor level: if the
business effect happened and `complete()` (or the handler deliverance)
still fails — or the `discard()` after a thrown handler succeeds where the
business transaction had already committed outside the idempotency row's
control — the key is deleted and a client retry RE-EXECUTES a request whose
effect may have partially happened. The interceptor is a transport-time
guard over a table the services share; making that window impossible
requires the request's business effect to commit inside the claim
transaction itself, which is a service-side design (the M0.8
`IdempotentConsumer` shows the event-side equivalent). Callers that need
effect-atomic dedupe must not put the only guard here.

### 7. The retry loop: conflict → read → map, with a bounded re-claim

`intercept` runs at most 3 claim attempts: claim → on `false` read the live
row → a record maps through the 422/409/replay rules → a `null` record (the
row expired between the failed claim and the read) loops back to claim
again. Three exhausted attempts throw 409: they can only happen while the
key stays live, and bounding keeps a pathological clock skew from looping
forever.

### 8. Canonicalization and scope pinning

- `canonicalJson` sorts object keys recursively; arrays stay positional;
  scalars follow JSON semantics (`undefined` → `null`); non-plain objects
  serialize via `JSON.stringify` as given.
- `requestHash(method, path, body)` = SHA-256 hex (the `CHAR(64)` column)
  of canonical `{ method: UPPER(method), path, body }` — key order in the
  client's body is irrelevant, `post` ≡ `POST`, a missing body ≡ `null`.
- `idempotencyScope(subject, route)` = `` `${subject}:${route}` `` truncated
  to 150 chars — the `VARCHAR(150)` column. The route is the request path
  (`req.path`, URL minus query string, falling back to `url`'s pathname) so
  two users on the same route with the same key stay independent, and one
  user's key cannot be replayed on another route.
- A key over `VARCHAR(100)`/`IDEMPOTENCY_KEY_MAX` throws
  `BadRequestException` BEFORE any SQL. A missing/blank/empty header or a
  non-HTTP context (cron, RabbitMQ) passes through untouched — the header
  opts the request in, other routes are never touched.

## Consequences

- Services opt in per-route; a service that needs idempotency instantiates
  one interceptor with its Prisma client and decorates the writes that
  matter. Nothing global changes.
- 422/409/BadRequest map through the shared error envelope
  (`VALIDATION_FAILED` / `CONFLICT` / `BAD_REQUEST`); a replay is a normal
  body with the stored status — observability can tell them apart by
  status alone.
- Replay bodies come from the JSONB column as serialized at completion:
  JSON round-trippers (objects, arrays, numbers, strings, null). An
  `undefined` handler result replays as JSON `null`.
- `purgeExpired` is exported standalone for the retention CronJob ("a
  CronJob removes expired rows", 16-libs.md) — deployment wiring is an ops
  milestone; nothing calls it yet.
- No new dependencies: `@nestjs/common`, `rxjs` and the app's Prisma
  client already in the workspace; the lib stays Nest-context-agnostic
  (structural types only, like every `libs/*`).
- The 24-hour TTL is the only expiry knob; the retention sweep should run
  at least daily to keep the table bounded.

## References

- `docs/design/16-libs.md` ("HTTP idempotency", testing row) — the
  contract of record
- `docs/design/03-common-tables.md` — `idempotency_keys` DDL and the
  service list that uses it
- `docs/tasks/m0.md` (M0.9.2 scope), `docs/tasks/m0.9.2-verification.md`
  (real output)
- `docs/adr/002-*` §7, `docs/adr/004-*` §1 — the structural raw-SQL client
  precedent
- `docs/adr/003-*` — lib-wiring pattern (constructor over module)

---

**Date**: 2026-11-06
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
