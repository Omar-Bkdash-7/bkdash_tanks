# Rotating the OTP pepper

`AUTH_OTP_PEPPER` is the server-side secret in the HMAC-SHA256 of every OTP
code (`apps/auth/src/otp/otp.service.ts`). Codes themselves live in Redis only
as that digest, so a leaked Redis dump without the pepper reveals no usable
code. This runbook covers swapping the pepper, which the service has no
automatic path for — it reads the value once at boot.

The value lives in the `bkdash-auth` Secret next to the JWT keys
(`docs/adr/020-kubernetes-applications.md`); nothing else reads it, and it is
never logged (the spec greps every log line for it).

## Blast radius

| Affected                                | Effect                                                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Codes already issued                    | Unverifiable from the moment the new value is live. Every one of these lives at most `AUTH_OTP_CODE_TTL_SECONDS` (default 300 s) |
| New requests                            | Unaffected — a new code is produced with the new value                                                                           |
| Access and refresh tokens               | **Not affected** — they are signed by the JWT keys, not by the pepper                                                            |
| Sessions, drafts, cached reference data | Not affected                                                                                                                     |
| Redis                                   | Nothing to flush: old `otp:*` records expire on their own                                                                        |

So a planned rotation costs at most one code lifetime of "that code did not
work, send another", and only for users who had a code in flight.

**All replicas must share one value.** A code issued by a replica with the old
pepper cannot be verified by a replica with the new one; that shows up as a
plain `invalid`, which is indistinguishable from a typo in the logs. Roll every
replica, or roll them within one TTL.

## Planned rotation

1. Generate a value: `openssl rand -hex 32` (the loader requires ≥16 characters
   and trims whitespace).
2. Write it into the `bkdash-auth` Secret under `AUTH_OTP_PEPPER`. Do not put it
   in a compose file, a ConfigMap, an issue or a chat message.
3. Restart every auth replica (`kubectl rollout restart deploy/auth`, or
   recreate the compose `auth` service). Auth validates the environment before
   boot, so a truncated paste fails the pod instead of starting unpeppered.
4. Verify, in this order:
   - request a code for a test account and verify it — `otp.issued` and
     `otp.verify.ok` in the log;
   - confirm a code issued _before_ the restart returns `invalid` (expected, not
     a bug);
   - check for `otp.redis.connection_error` — a new one means the restart left a
     replica pointing at the wrong Redis, not the pepper.
5. Record the rotation date in the change log. Codes issued before it stop
   working by themselves; there is nothing to clean up.

## Emergency rotation (suspected exposure)

Same steps, immediately, plus:

1. Treat the pepper as compromised only if the environment/secrets store was
   readable; a Redis dump alone does not expose it.
2. If the store was readable, also rotate everything that shares it: the JWT
   signing key (`docs/runbooks/rotate-jwt-keys.md`) and the database passwords
   (`docs/runbooks/rotate-database-passwords.md`).
3. Revoke sessions that may have been minted during the exposure window
   (`auth.session.revoked`); a minted token is a bigger problem than an OTP.
4. Do **not** restore the old pepper afterwards. That would make pre-rotation
   codes verifiable again until their TTL runs out.

## Why there is no pepper version

A versioned pepper (store a version per OTP record, accept two values during a
transition) would shrink the inconvenience from "codes in flight die" to "codes
in flight survive", at the cost of a second live secret, a second accepted
digest path, and a migration of the stored record format — for a credential
whose whole life is five minutes.

The codebase therefore treats rotation as a whole-value swap and keeps the
blast radius small instead: short TTL, five attempts, single use. This decision
is recorded in `docs/adr/010-auth-otp-service.md` §4; revisit it only if the
code lifetime grows.
