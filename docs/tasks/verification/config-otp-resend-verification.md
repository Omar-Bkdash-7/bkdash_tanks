# `/v1/config` — the OTP resend interval: verification log

Date: 2026-12-03.

## Why

`docs/design/04-auth.md` rule 1 makes the resend interval configurable
(`AUTH_OTP_RESEND_INTERVAL_SECONDS`, default 60 s) and the client UI is
supposed to count it down. The number was not in `GET /v1/config`, so every
client had to guess: the Flutter kit used a constant 60 s, which a deployment
that set 120 would have told the user "resend now" while auth still answered
429, and one that set 30 would have made the user wait twice as long as the
server requires.

## What

| Piece | Change |
|---|---|
| `gateway-runtime.config.ts` | `otpResendIntervalSeconds`, read from **`AUTH_OTP_RESEND_INTERVAL_SECONDS`** — auth's own variable, not a `GATEWAY_*` copy: one name, one value, in both services of a deployment. Defaults to 60, rejects 0 and anything above a day. |
| `tokens.ts` / `app.module.ts` | `OTP_RESEND_INTERVAL` provider, the same shape as `GATEWAY_ACCESS_TOKEN_TTL`. |
| `config.controller.ts` | `auth.otpResendIntervalSeconds` in the zod schema (optional, always sent) and the response. |
| `deploy/compose/docker-compose.yml` | the gateway service gets the same variable (it only reached auth before). |
| `deploy/k8s/base/gateway/deployment.yaml` | `AUTH_OTP_RESEND_INTERVAL_SECONDS: "60"`, the literal the auth deployment sets. |
| `docs/openapi/openapi.json` | regenerated with `openapi:generate`; the only difference is the new property — it is not in a `required` list. |
| `docs/design/04-auth.md`, `docs/api/openapi.md` | the cooldown the client reads, and where it comes from. |

The contract version is unchanged: the field is additive (an old client
ignores it), and the repository's rule is to bump the version only when a
change is not purely additive. The Flutter contract lock is re-synced in its
own pull request.

## Gates

| Gate | Command | Result |
|---|---|---|
| unit | `npx vitest run apps/gateway/src/gateway-runtime.config.spec.ts` | **3 passed** (default 60, parsed 45, 0 refused) |
| unit (all) | `npm test` | **609 passed**, 1 skipped |
| typecheck | `npm run typecheck` | clean |
| lint | `npm run lint` | 0 warnings, 0 errors |
| contract | `OPENAPI_OUT=… vitest run … openapi.generate.e2e-spec.ts` | **1 passed**, one property added |
| contract drift | `node scripts/contract-diff.mjs --base <origin/main contract>` | **OK: no breaking contract drift detected** |
| contract check | `openapi:check` | no difference (the workflow runs it on every pull request) |

## Decisions

1. **The gateway reads `AUTH_OTP_RESEND_INTERVAL_SECONDS`, not a `GATEWAY_*`
   mirror.** The number the client reads has to be the number auth enforces;
   a second name with a second default is exactly how the two drift (the
   access-token TTL already carries that risk, and `/v1/config` publishing it
   would make the drift visible to users).
2. **The variable is now in both services' environments.** Reading it in the
   gateway without deploying it there would have published the default 60
   while a deployment enforced 120 — worse than the missing field.
3. **The field is optional in the schema, and always sent.** A required
   response property is a breaking change (`docs/api/openapi.md`, "Breaking
   changes"), and the first push proved it: `contract-diff` failed with
   "new required property added". Optional-but-honoured is the trade
   ADR-084 made for `Idempotency-Key`. On the client, absent now means a
   gateway older than the field — its auth enforced the 60 s default — not a
   deployment that chose a number.
4. **The contract version does not move.** Additive response field, and the
   Flutter side pins the contract with a hash; a version bump here would
   demand a matching backend release for no client benefit.

## Not verified

- **No running deployment was checked end to end**: the compose and kind
  stacks were not started here; the values come from the manifests and the
  unit spec, and `Deploy on kind` / `Boot smoke` are the workflows that
  exercise a real boot.
- **The Flutter client is a separate pull request**: it syncs the contract
  and reads the field; until it merges, the app still uses its constant.
