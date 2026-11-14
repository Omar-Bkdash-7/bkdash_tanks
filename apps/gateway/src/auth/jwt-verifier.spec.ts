import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { SignJWT } from 'jose';
import { ALL_PERMISSIONS } from '@bkdash/common';
import { JwtVerifier } from './jwt-verifier.js';
import type { GatewayAuthConfig } from './gateway-auth.config.js';

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';
const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

/** A SECOND key pair — a token minted for another key generation. */
const otherKey = createPrivateKey(
  generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString(),
);

const config: GatewayAuthConfig = {
  publicKeyPem: PUBLIC_PEM,
  kid: KID,
  issuer: ISSUER,
  cors: { enabled: false, origins: [] },
};

async function mint(claims: Record<string, unknown>, options?: {
  kid?: string;
  signWith?: ReturnType<typeof createPrivateKey>;
  expires?: string | number;
}): Promise<string> {
  return new SignJWT({
    role: claims['role'],
    permissions: claims['permissions'],
    sid: claims['sid'],
  })
    .setProtectedHeader({ alg: 'RS256', kid: options?.kid ?? KID, typ: 'JWT' })
    .setSubject(claims['sub'] as string)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(options?.expires ?? '15m')
    .sign(options?.signWith ?? privateKey);
}

describe('JwtVerifier (local verification, M1.7)', () => {
  it('verifies a valid ADMIN token: signature, kid, issuer and claims', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint({
      sub: SUB,
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
      sid: SID,
    });

    const claims = await verifier.verify(token);
    expect(claims).toEqual({
      sub: SUB,
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
      sid: SID,
    });
  });

  it('verifies a CUSTOMER token with the empty permission set', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint({ sub: SUB, role: 'CUSTOMER', permissions: [], sid: SID });
    expect(await verifier.verify(token)).toMatchObject({
      role: 'CUSTOMER',
      permissions: [],
    });
  });

  it('rejects an expired token', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint(
      { sub: SUB, role: 'ADMIN', permissions: [], sid: SID },
      { expires: -60 },
    );
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it('rejects a token signed by another key (bad signature)', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint(
      { sub: SUB, role: 'ADMIN', permissions: [], sid: SID },
      { signWith: otherKey },
    );
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it('rejects a token whose header names another kid (key generation mismatch)', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint(
      { sub: SUB, role: 'ADMIN', permissions: [], sid: SID },
      { kid: 'another-generation' },
    );
    await expect(verifier.verify(token)).rejects.toThrow(/unrecognized kid/);
  });

  it('rejects a token of another issuer', async () => {
    const verifier = new JwtVerifier(config);
    // Signed correctly but with iss from elsewhere: mint manually.
    const token = await new SignJWT({
      role: 'ADMIN',
      permissions: [],
      sid: SID,
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(SUB)
      .setIssuer('someone-else')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privateKey);
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it('rejects a signature claiming a claims shape auth never mints', async () => {
    const verifier = new JwtVerifier(config);
    // permissions is not a string array — not a token auth would sign.
    const token = await new SignJWT({
      role: 'ADMIN',
      permissions: 'everything',
      sid: SID,
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(SUB)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privateKey);
    await expect(verifier.verify(token)).rejects.toThrow();
  });

  it('is a REAL verifier: a tampered byte breaks the signature', async () => {
    const verifier = new JwtVerifier(config);
    const token = await mint({
      sub: SUB,
      role: 'CUSTOMER',
      permissions: [],
      sid: SID,
    });
    // Flip the role claim inside the payload segment without re-signing.
    const [head, payload, signature] = token.split('.');
    const forgedPayload = Buffer.from(payload!, 'base64url')
      .toString('utf8')
      .replace('CUSTOMER', 'ADMIN  ');
    const forged = `${head}.${Buffer.from(forgedPayload).toString('base64url')}.${signature}`;
    await expect(verifier.verify(forged)).rejects.toThrow();
  });
});
