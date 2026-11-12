import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, beforeAll } from 'vitest';
import {
  loadTokenConfig,
  type TokenConfig,
} from './token.config.js';
import { TokenService } from './token.service.js';

function rsaPems(): { privateKeyPem: string; publicKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const pems = rsaPems();

function configFor(overrides: Partial<TokenConfig> = {}): TokenConfig {
  return {
    privateKeyPem: pems.privateKeyPem,
    publicKeyPem: pems.publicKeyPem,
    kid: 'test-key-1',
    ttlSeconds: 900,
    issuer: 'bkdash-auth',
    ...overrides,
  } as TokenConfig;
}

const claims = {
  sub: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d90',
  role: 'ADMIN' as const,
  permissions: ['users:manage', 'sales:read'],
  sid: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d91',
};

describe('loadTokenConfig', () => {
  it('accepts raw PEMs and freezes the config', () => {
    const config = loadTokenConfig({
      AUTH_JWT_PRIVATE_KEY: pems.privateKeyPem,
      AUTH_JWT_PUBLIC_KEY: pems.publicKeyPem,
      AUTH_JWT_KID: 'k-1',
    });
    expect(config.kid).toBe('k-1');
    expect(config.ttlSeconds).toBe(900);
    expect(config.issuer).toBe('bkdash-auth');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('decodes base64-wrapped PEMs', () => {
    const config = loadTokenConfig({
      AUTH_JWT_PRIVATE_KEY: Buffer.from(pems.privateKeyPem).toString('base64'),
      AUTH_JWT_PUBLIC_KEY: Buffer.from(pems.publicKeyPem).toString('base64'),
      AUTH_JWT_KID: 'k-2',
      AUTH_JWT_ACCESS_TTL_SECONDS: '600',
    });
    expect(config.ttlSeconds).toBe(600);
    expect(config.privateKeyPem).toContain('-----BEGIN');
  });

  it('rejects a public key that does not belong to the private key', () => {
    const other = rsaPems();
    expect(() =>
      loadTokenConfig({
        AUTH_JWT_PRIVATE_KEY: pems.privateKeyPem,
        AUTH_JWT_PUBLIC_KEY: other.publicKeyPem,
        AUTH_JWT_KID: 'k',
      }),
    ).toThrow(/does not match/);
  });

  it('rejects an unparseable private key', () => {
    expect(() =>
      loadTokenConfig({
        AUTH_JWT_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----',
        AUTH_JWT_PUBLIC_KEY: pems.publicKeyPem,
        AUTH_JWT_KID: 'k',
      }),
    ).toThrow(/parseable/);
  });

  it('fails fast listing every missing variable', () => {
    expect(() => loadTokenConfig({})).toThrow(/Invalid token configuration/);
  });

  it('bounds the TTL to the design window (10-15 minutes)', () => {
    expect(() =>
      loadTokenConfig({
        AUTH_JWT_PRIVATE_KEY: pems.privateKeyPem,
        AUTH_JWT_PUBLIC_KEY: pems.publicKeyPem,
        AUTH_JWT_KID: 'k',
        AUTH_JWT_ACCESS_TTL_SECONDS: '599',
      }),
    ).toThrow();
    expect(() =>
      loadTokenConfig({
        AUTH_JWT_PRIVATE_KEY: pems.privateKeyPem,
        AUTH_JWT_PUBLIC_KEY: pems.publicKeyPem,
        AUTH_JWT_KID: 'k',
        AUTH_JWT_ACCESS_TTL_SECONDS: '901',
      }),
    ).toThrow();
  });
});

describe('TokenService', () => {
  let service: TokenService;

  beforeAll(() => {
    service = new TokenService(configFor());
  });

  it('signs and verifies the four mandated claims', async () => {
    const issued = await service.sign(claims);

    expect(issued.expiresInSeconds).toBe(900);
    const verified = await service.verify(issued.accessToken);
    expect(verified.sub).toBe(claims.sub);
    expect(verified.role).toBe('ADMIN');
    expect(verified.permissions).toEqual(claims.permissions);
    expect(verified.sid).toBe(claims.sid);
    expect(verified.iss).toBe('bkdash-auth');
    expect(verified.exp).toBeGreaterThan(verified.iat);
  });

  it('carries the kid and RS256 in the header', async () => {
    const issued = await service.sign(claims);
    const header = JSON.parse(
      Buffer.from(issued.accessToken.split('.')[0], 'base64url').toString('utf8'),
    );
    expect(header.alg).toBe('RS256');
    expect(header.kid).toBe('test-key-1');
    expect(header.typ).toBe('JWT');
  });

  it('the token verifies with the PUBLIC key alone (gateway parity)', async () => {
    // A service holding a DIFFERENT private key but the same public key
    // verifies the token — verification is driven by the public half only,
    // exactly what the M1.7 gateway will do.
    const verifier = new TokenService(
      configFor({ ...rsaPems(), publicKeyPem: pems.publicKeyPem }),
    );
    const issued = await service.sign(claims);
    const verified = await verifier.verify(issued.accessToken);
    expect(verified.sub).toBe(claims.sub);
  });

  it('rejects a tampered payload', async () => {
    const issued = await service.sign(claims);
    const [header, , signature] = issued.accessToken.split('.');
    const tampered = `${header}.${Buffer.from(
      JSON.stringify({ ...claims, role: 'STAFF' }),
    ).toString('base64url')}.${signature}`;
    await expect(service.verify(tampered)).rejects.toThrow();
  });

  it('rejects an expired token (crafted with a past exp)', async () => {
    const { SignJWT } = await import('jose');
    const expiredToken = await new SignJWT({
      role: claims.role,
      permissions: claims.permissions,
      sid: claims.sid,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(claims.sub)
      .setIssuer('bkdash-auth')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(createPrivateKey(pems.privateKeyPem));

    await expect(service.verify(expiredToken)).rejects.toThrow();
  });

  it('rejects a token from a different issuer', async () => {
    const otherIssuer = new TokenService(configFor({ issuer: 'other' }));
    const issued = await otherIssuer.sign(claims);
    await expect(service.verify(issued.accessToken)).rejects.toThrow();
  });

  it('rejects a token signed by another key of the same algorithm', async () => {
    const other = new TokenService(configFor({ ...rsaPems() }));
    const issued = await other.sign(claims);
    await expect(service.verify(issued.accessToken)).rejects.toThrow();
  });
});
