import { createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
import { parseAccessTokenClaims, type AccessTokenClaims } from '@bkdash/contracts';
import type { GatewayAuthConfig } from './gateway-auth.config.js';

/**
 * The gateway's LOCAL token verification (docs/design/04-auth.md): the
 * public key only — the private key never leaves auth — pinned to RS256,
 * the configured issuer and the configured `kid`. A token minted for a
 * different key generation (another `kid`), a token of another issuer or
 * an expired one fails HERE, before any route logic runs.
 *
 * This is deliberately its own class (not auth's TokenService): auth signs
 * and verifies with BOTH key halves; the gateway verifies with the public
 * half only and additionally pins the `kid` (the "(and kid)" of M1.7).
 */
export class JwtVerifier {
  private readonly key: ReturnType<typeof createPublicKey>;
  private readonly kid: string;
  private readonly issuer: string;

  constructor(config: GatewayAuthConfig) {
    this.key = createPublicKey(config.publicKeyPem);
    this.kid = config.kid;
    this.issuer = config.issuer;
  }

  /**
   * Verifies signature (RS256), expiry, issuer and `kid`, then validates
   * the claims against the contracts schema. Throws on any mismatch —
   * the guard maps EVERY failure to 401 and must not treat a bad token
   * as valid.
   */
  async verify(accessToken: string): Promise<AccessTokenClaims> {
    const { payload, protectedHeader } = await jwtVerify(
      accessToken,
      this.key,
      {
        algorithms: ['RS256'],
        issuer: this.issuer,
      },
    );

    // The kid selects the key: a token whose header names another key id
    // was not minted for the key this gateway was configured with.
    if (protectedHeader.kid !== this.kid) {
      throw new Error(`unrecognized kid "${String(protectedHeader.kid)}"`);
    }

    return parseAccessTokenClaims(payload);
  }
}
