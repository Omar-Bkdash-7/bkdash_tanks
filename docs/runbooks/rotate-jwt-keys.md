# Rotating JWT keys

bkdash verifies JWTs using public keys published by auth. Rotating JWT keys
means rotating the signing key pair in auth and updating the public key the
gateway (and any other verifier) uses to verify tokens.

This runbook covers the safe order: rotate on the auth side first, then verify
the gateway still accepts tokens, then retire the old key.

## Roles

- **auth** owns the key pair and the public-key material.
- **gateway** verifies tokens locally using the public key. It has no signing
  key and no database.
- The rotation must keep tokens valid during the transition: old tokens must
  still verify until they expire or are revoked.

## Before you rotate

1. Decide the reason and the window. Planned rotation (scheduled key rollover)
   is different from an emergency rotation (suspected key exposure). This
   runbook assumes a planned rotation; an emergency rotation is faster and may
   revoke sessions.
2. Confirm where the public key is served from and how the gateway obtains it:
   a well-known URL, a mounted file, an env var, or a secret. Use whatever the
   current deploy actually does; do not assume a path that only exists in a
   plan.
3. Confirm the TTL of current tokens. If access tokens live long, a rotation
   may need the old key to stay valid longer than you expect. Plan around the
   real TTL, not the desired one.

## Rotating on auth

1. Generate the new key pair (or have the platform do it).
2. Publish the new public key alongside the old one, so verifiers can still
   verify tokens signed by the old key.
3. Start signing new tokens with the new key.
4. Keep the old public key available until no live token is signed by it.

Do not remove the old public key before old tokens have expired or been
revoked. Cutting it early makes live tokens unverifiable and looks like token
failure.

## Verifying the gateway

After auth starts signing with the new key:

1. Obtain a fresh token signed by the new key (a real login, or a test token if
   the system supports it).
2. Call a protected gateway route with the new token and confirm it is accepted.
3. Optionally, confirm an old token (signed by the old key, still within its
   TTL and not revoked) is still accepted during the overlap window.
4. Check the gateway logs for verification failures. A spike there means the
   gateway is using the wrong key or an old key was removed too early.

If the gateway fails to verify new tokens, stop and fix the gateway's public-key
material before continuing. Do not keep signing with the new key if verifiers
cannot verify it.

## Retiring the old key

Retire the old key only when:

- no live token is signed by it (they either expired or were revoked); and
- you have verified new tokens verify correctly everywhere that verifies.

Then remove the old public key from where it was published. Record the
retirement time and the reason.

## If rotation goes wrong

- If new tokens are not verifiable, revert to signing with the old key until
  verifiers are fixed. Do not continue with an unverifiable signing key.
- If you suspect key exposure, revoke affected sessions and rotate faster;
  treat this as an emergency, not a planned rotation.
- If tokens fail in production, confirm the overlap window is still in place
  and the old key is still published.

## Records to keep

- rotation time;
- old key id and new key id (or identifiers you use);
- where the public key is published;
- overlap window used;
- verification results (gateway and any other verifier);
- retirement time of the old key.

## Related

- `docs/runbooks/rotate-database-passwords.md`
- auth key material and public-key publication docs
- `docs/api/openapi.md` — the `/v1/auth/*` contract, including token shapes.
