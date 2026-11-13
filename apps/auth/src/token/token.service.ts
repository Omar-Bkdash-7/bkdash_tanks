import { createPrivateKey, createPublicKey } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { TokenConfig } from './token.config.js';

/**
 * The access-token mint of the auth service (docs/tasks/m1.md M1.4;
 * docs/design/04-auth.md session rule 4): a JWT signed **asymmetrically**
 * (RS256) with a `kid` header, lifetime 10-15 minutes, carrying exactly the
 * claims the design names — `sub`, `role`, `permissions`, `sid` — plus the
 * standard `iss`/`iat`/`exp`.
 *
 * The private key signs; the public key verifies. The M1.7 gateway verifies
 * locally with the public key and the `kid` (keys from a Secret) — it never
 * calls back into auth to validate a token.
 */
export interface AccessTokenClaims {
  /** The user id. */
  sub: string;
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
  /** The permission strings the session may use (ADMIN: everything). */
  permissions: string[];
  /** The session id — revoked via `auth.session.revoked` (M1.8). */
  sid: string;
}

export interface IssuedAccessToken {
  accessToken: string;
  expiresInSeconds: number;
}

/** The verified claims plus the standard ones a consumer may read. */
export type VerifiedAccessToken = AccessTokenClaims & {
  iss: string;
  iat: number;
  exp: number;
};

export class TokenService {
  private readonly privateKey: ReturnType<typeof createPrivateKey>;
  private readonly publicKey: ReturnType<typeof createPublicKey>;
  private readonly config: TokenConfig;

  constructor(config: TokenConfig) {
    this.config = config;
    this.privateKey = createPrivateKey(config.privateKeyPem);
    this.publicKey = createPublicKey(config.publicKeyPem);
  }

  /** The configured lifetime in seconds (10-15 minutes). */
  get expiresInSeconds(): number {
    return this.config.ttlSeconds;
  }

  /**
   * Mints one access token. `permissions` is the caller's resolved set
   * (ADMIN → the whole catalog, STAFF → its rows, CUSTOMER → empty); the
   * service only signs what it is given.
   */
  async sign(claims: AccessTokenClaims): Promise<IssuedAccessToken> {
    // jose reads a NUMBER here as an absolute epoch-seconds timestamp (not
    // an offset) — compute `now + ttl` explicitly.
    const nowSeconds = Math.floor(Date.now() / 1000);
    const accessToken = await new SignJWT({
      role: claims.role,
      permissions: claims.permissions,
      sid: claims.sid,
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.config.kid, typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(this.config.issuer)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + this.config.ttlSeconds)
      .sign(this.privateKey);

    return { accessToken, expiresInSeconds: this.config.ttlSeconds };
  }

  /**
   * Verifies signature, expiry and issuer (algorithms pinned to RS256) and
   * returns the claims. Throws on any mismatch — callers must not catch
   * their way into treating a bad token as valid.
   */
  async verify(accessToken: string): Promise<VerifiedAccessToken> {
    const { payload } = await jwtVerify(accessToken, this.publicKey, {
      algorithms: ['RS256'],
      issuer: this.config.issuer,
      // typ/JWT via the header check jose performs implicitly.
    });

    return {
      sub: zodString(payload['sub']),
      role: payload['role'] as AccessTokenClaims['role'],
      permissions: zodStringArray(payload['permissions']),
      sid: zodString(payload['sid']),
      iss: payload['iss'] ?? this.config.issuer,
      iat: payload['iat'] ?? 0,
      exp: payload['exp'] ?? 0,
    };
  }

  /**
   * Mints ONE refresh token (docs/design/04-auth.md session rule 5; the
   * `refresh_tokens` table of record): a JWT whose `jti` EQUALS the table's
   * row id, carrying `sub` (the user), `sid` (the session the family
   * belongs to) and `fam` (the rotation family id). The token itself is
   * NEVER stored — only its SHA-256 (the `SessionService` hashes it).
   *
   * `fam` is deliberately absent from access tokens and `permissions`/
   * `role` are deliberately absent from refresh tokens: the two token kinds
   * are distinguishable by their claims alone.
   */
  async signRefreshToken(input: {
    sub: string;
    sid: string;
    familyId: string;
    jti: string;
    ttlSeconds: number;
  }): Promise<string> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    return new SignJWT({
      sid: input.sid,
      fam: input.familyId,
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.config.kid, typ: 'JWT' })
      .setSubject(input.sub)
      .setJti(input.jti)
      .setIssuer(this.config.issuer)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + input.ttlSeconds)
      .sign(this.privateKey);
  }

  /**
   * Verifies a refresh token's signature, expiry, issuer AND the `fam`
   * claim that only refresh tokens carry (an access token presented to the
   * rotation endpoint fails here). Returns the verified claims.
   */
  async verifyRefreshToken(
    token: string,
  ): Promise<{ sub: string; sid: string; familyId: string; jti: string; exp: number }> {
    const { payload } = await jwtVerify(token, this.publicKey, {
      algorithms: ['RS256'],
      issuer: this.config.issuer,
    });

    const familyId = payload['fam'];
    if (typeof familyId !== 'string' || familyId.length === 0) {
      // Not a refresh token (an access token has no `fam`).
      throw new Error('token is not a refresh token (missing fam claim)');
    }

    return {
      sub: zodString(payload['sub']),
      sid: zodString(payload['sid']),
      familyId,
      jti: zodString(payload['jti']),
      exp: payload['exp'] ?? 0,
    };
  }
}

function zodString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('token claim missing or not a string');
  }
  return value;
}

function zodStringArray(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string')
  ) {
    throw new Error('permissions claim missing or not a string array');
  }
  return value as string[];
}
