import { z } from 'zod';
import { userRoleSchema } from './events.js';
import { permissionWireSchema } from './rpc.js';

/*
 * The JWT claims contract between auth (the only signer, M1.4) and its
 * verifiers — the M1.7 gateway first (docs/design/04-auth.md: "the gateway
 * verifies them locally with the public key"; docs/tasks/m1.md M1.7).
 *
 * Session rule 4: the access token is signed asymmetrically with a `kid`
 * header and carries EXACTLY `sub`, `role`, `permissions` and `sid` (plus
 * the standard `iss`/`iat`/`exp`). A verifier that finds anything else —
 * or anything missing — must reject the token: the claims schema is
 * `.strict()` on purpose.
 */

/** The claims INSIDE the access token (no iss/iat/exp — the JWT envelope). */
export const accessTokenClaimsSchema = z
  .object({
    /** The user id. */
    sub: z.uuid(),
    role: userRoleSchema,
    /** The permission strings the session may use (ADMIN: the catalog). */
    permissions: z.array(permissionWireSchema),
    /** The session id — M1.8 revokes it via `auth.session.revoked`. */
    sid: z.uuid(),
  })
  .strict();

export type AccessTokenClaims = z.infer<typeof accessTokenClaimsSchema>;

/**
 * Verifies a RAW JWT payload against the claims contract: picks exactly
 * the four claim fields and lets `.strict()` reject anything unexpected.
 * `iss`/`iat`/`exp` are the JWT envelope, verified by the JWT library —
 * not part of this schema.
 */
export function parseAccessTokenClaims(payload: unknown): AccessTokenClaims {
  const record = payload as Record<string, unknown>;
  return accessTokenClaimsSchema.parse({
    sub: record['sub'],
    role: record['role'],
    permissions: record['permissions'],
    sid: record['sid'],
  });
}
