# ADR-010: The auth OTP service — Redis store boundary, HMAC and timing discipline (M1.2)

## Status

Accepted

## Context

M1.2 builds the OTP engine that every later auth task sits on: `OtpService`
issues six-digit codes and verifies them, on Redis, with the key formats of
`docs/design/04-auth.md` (`otp:{purpose}:{sha256(email)}` and
`otp:cooldown:{sha256(email)}`), the mandated policy (5-minute TTL, 5
attempts, 60-second resend interval, all configurable), HMAC-SHA256 with a
server pepper, constant-time comparison and deletion after success. Emails
are canonicalized (lowercase) and phones normalized to E.164 with
`libphonenumber-js`.

The design fixes WHAT the data looks like but leaves open the shape of the
code around it (store abstraction, atomicity mechanics, test seams). The
decisions below resolve that; M1.4 will wire the RPC handlers and is
expected to reshape only the module shell, not the service.

## Decisions

### 1. The design's key formats are law — and the store owns them

`buildOtpKeys(purpose, identityHash)` produces exactly
`otp:{purpose}:{sha256(email)}` and `otp:cooldown:{sha256(email)}`. The
cooldown key deliberately has **no purpose segment**: the design table lists
it per-identity, so the resend throttle is shared across purposes of the
same address (anti-abuse has one budget per human, not one per flow). The
record is a Redis hash (`hmac`, `attempts`, `sentAtMs`) — the design's
"HMAC of the code + attempt count + sent time" verbatim, with epoch
milliseconds as the timestamp encoding.

### 2. One `OtpStore` interface; the fake mirrors the Lua, the int test confirms the Lua

`apps/auth/src/otp/otp.store.ts` declares the boundary (`issue`/`load`/
`claim`) plus the key builders, so unit tests run an in-memory fake against
fake timers instead of a live Redis. The Lua scripts in
`redis-otp.store.ts` are the semantics of record, and the unit fake is a
hand-mirror of them; the integration test (`apps/auth/test/otp.int-spec.ts`)
then replays every behavior against a real container Redis with tiny TTLs
(2 s TTL, 1 s resend), including the concurrent double-verification. The
design's "a correct code works once only" depends on claim being one atomic
script (compare + delete), never load-mutate-write.

- `ISSUE_SCRIPT`: cooldown armed → refuse and report the remaining
  milliseconds (defensive: a manually persisted flag without TTL is treated
  as the full interval instead of blocking forever); otherwise replace any
  old record and arm the cooldown in one atomic step.
- `CLAIM_SCRIPT`: absent → unknown; attempts ≥ cap → locked **before**
  anything else (an attacker who just spent the budget cannot squeeze one
  more compare in); wrong digest → bump attempts (the record keeps its
  original TTL — the lock-out lives until the code dies, not until some
  separate lock key); right digest → `DEL`.

### 3. Constant-time means in-process; the script compare is integrity-only

`crypto.timingSafeEqual` on the SHA-256/HMAC hex digests runs in Node
before the claim; the script's `hmac ~= ARGV[1]` recheck is an integrity
guard inside the atomic window, not the guess oracle — it compares two
_digests_ the caller cannot predict without the pepper, so timing leaks
nothing about which digits are wrong. The claim's verdict is authoritative
around races; a mismatch between the Node pre-check and a `claimed` verdict
logs `otp.verify.divergence` (record replaced mid-flight) without turning
into an error.

### 4. Codes, pepper and policy: CSPRNG digits, env-driven config, fail-loud cross-checks

- Codes come from `crypto.randomInt(0, 10**length)` padded with zeros —
  `randomInt` is rejection-sampled, so leading zeros are uniform and there
  is no modulo bias; `codeLength` is configurable but capped at 9
  (`10**9` stays far below `2**53`).
- `loadOtpConfig` (zod, same aggregated fail-fast shape as `loadConfig`)
  reads `AUTH_OTP_PEPPER` (mandatory, ≥16 chars after trim),
  `AUTH_OTP_CODE_TTL_SECONDS` (300), `AUTH_OTP_RESEND_INTERVAL_SECONDS`
  (60), `AUTH_OTP_MAX_ATTEMPTS` (5), `AUTH_OTP_CODE_LENGTH` (6), plus the
  cross-check `resend ≤ TTL` — a code that dies before a resend is possible
  is a misconfiguration, not a runtime surprise.
- The service constructor re-asserts the pepper length so a programmatically
  constructed instance cannot silently run unpeppered.
- Rotation is a whole-value swap, with no version field on the record and no
  transition window: versioned acceptance would need a second live secret, a
  second accepted digest path and a stored-format migration, to save at most one
  five-minute lifetime of codes. The swap, its blast radius and its
  verification steps live in `docs/runbooks/rotate-otp-pepper.md`.

### 5. Contact normalization is canonicalization-grade, not validation-grade

`apps/auth/src/contact/normalize.ts`:

- `normalizeEmail` = trim + lowercase (the M1.1 seed rule), then the HTML5
  email shape — the exact pattern zod's `z.email()` accepts — so the
  canonicalizer and the M1.4/M1.5 API schemas agree on what is an address.
- `normalizePhone(text, { defaultCountry? })` → E.164 via
  `libphonenumber-js`. `+`-prefixed input never needs a country; national
  writing is accepted only with an explicit `defaultCountry` (v1 invents no
  country implicitly — the "E.164-explicit" rule). `isValid()` gates the
  result, so fictional-but-well-formed numbers fail like real garbage.
- Both throw `TypeError` with messages that **never echo the input** — the
  exceptions are safe to surface in logs because the canonical contact is
  live PII.

### 6. Logging: outcome and counters only; redaction stays defense-in-depth

The service logs `otp.issued`, `otp.verify.ok|invalid|locked|not_found`,
`otp.issue.cooldown`, `otp.verify.divergence` with `purpose`, TTL/interval
ms and attempt counters — never the code, digests or addresses. The unit
spec greps every captured log line for the code, its HMAC digest, the
address and its sha256 and fails on any hit; the pino redaction layer
(`otp`/`hash`/`token`/`secret` keys) remains the second line of defense for
callers that pass richer objects. The Redis store logs only connection
errors (with an always-attached `error` listener — an ioredis client
without one crashes Node on the first connection problem).

### 7. `OtpModule` is a global provider shell; the real wiring belongs to M1.4

`OtpModule.forRoot({ config, redisUrl | store })` publishes `OtpService`
globally via a factory provider (the `LoggingModule` pattern: inject
`LOGGER` as an _optional_ dependency, run logger-less when absent). A
`store` override lets host apps/tests run without a Redis connection. The
runtime shape is deliberately minimal — `auth.otp.request`/`verify`
handlers (M1.4) will import `OtpService` and dictate the final boot wiring.

### 8. `ioredis` becomes a used dependency; `libphonenumber-js` is the one new runtime dependency

`ioredis@^5.11.1` was already in `package.json` (M0 planning); M1.2 is its
first consumer. The single new dependency is `libphonenumber-js@^1.13.15`,
required by the task text itself ("phone (E.164 with `libphonenumber-js`)"):
metadata-driven parsing/formatting is the only correct way to canonicalize
phones, and hand-rolled regexes accept invalid national numbering.
`maxRetriesPerRequest: 3` bounds command retries so a dead Redis surfaces as
a thrown error instead of a hung request, and `commandTimeout: 5_000` bounds
the wait the retry bound does not cover. The offline queue stays on: a client
that has just booted has not connected yet, and disabling the queue fails the
first request of a healthy process — the bound is time, not a flag. The store
implements `onApplicationShutdown` →
`close()` for Nest lifecycle cleanup, and `OtpModule` now hands it the
optional `LOGGER`, so `otp.redis.connection_error` reaches a log sink
instead of being dropped.

The failure policy is written down and pinned by tests: a storage error turns
`issue` into a rejection (no code leaves the service) and `verify` into a
rejection or a failed request — never `invalid` (the user would retype) and
never `ok` (the session would be granted). `otp.service.spec.ts` covers the
service against a store that fails one operation, and `otp.int-spec.ts`
against a closed connection.

## Consequences

- Redis is now a hard runtime dependency of `apps/auth` the moment
  `OtpModule.forRoot` is imported — boot wiring (M1.4) must fail loudly on
  `AUTH_REDIS_URL` absence (`.env.example` documents it).
- Resending replaces the record wholesale: a stale code becomes a plain
  wrong guess afterwards (the int test pins this) — no extra invalidation
  machinery is needed.
- The lock-out state is "record survives until TTL": an identity that
  burned its attempts waits out the code lifetime. That is the fail-closed
  reading of "at most 5 attempts"; a deliberate unlock path can be added
  later without schema change.
- The in-memory fake must evolve in lockstep with the Lua scripts; a
  behavioral drift is caught by the integration test's identical scenario
  list, not by the unit suite alone.

## References

- `docs/design/04-auth.md` (Redis keys table, OTP and session rules 1–2)
- `docs/tasks/m1.md` (M1.2 scope), `docs/tasks/m1.2-verification.md`
  (real output)
- ADR-009 (bootstrap seed whose email/phone rules this module canonicalizes)
- ADR-008 (the CI gate that runs the new specs)

---

**Date**: 2026-11-11
**Participants**: implementation session, lab owner (approval)
