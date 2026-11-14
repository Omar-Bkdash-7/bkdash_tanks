import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { loadGatewayAuthConfig } from './gateway-auth.config.js';

/** A real RSA public key PEM (fresh per run; the loader never cares who). */
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const BASE_ENV = {
  GATEWAY_JWT_PUBLIC_KEY: PUBLIC_PEM,
  GATEWAY_JWT_KID: 'e2e-key-1',
} satisfies Record<string, string>;

describe('loadGatewayAuthConfig (fail-fast, M1.7)', () => {
  it('parses the minimal environment with the default issuer and CORS disabled', () => {
    const config = loadGatewayAuthConfig(BASE_ENV);

    expect(config.publicKeyPem).toBe(PUBLIC_PEM.trim());
    expect(config.kid).toBe('e2e-key-1');
    expect(config.issuer).toBe('bkdash-auth');
    // The secure default: NO CORS at all unless configured.
    expect(config.cors).toEqual({ enabled: false, origins: [] });
  });

  it('accepts a base64-encoded PEM (how a k8s Secret lands in an env var)', () => {
    const config = loadGatewayAuthConfig({
      ...BASE_ENV,
      GATEWAY_JWT_PUBLIC_KEY: Buffer.from(PUBLIC_PEM).toString('base64'),
    });
    expect(config.publicKeyPem).toBe(PUBLIC_PEM.trim());
  });

  it('rejects a missing or unparseable public key, and a missing kid, naming each variable', () => {
    expect(() => loadGatewayAuthConfig({ GATEWAY_JWT_KID: 'k' })).toThrow(
      /GATEWAY_JWT_PUBLIC_KEY/,
    );
    expect(() =>
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_JWT_PUBLIC_KEY: 'definitely-not-a-key',
      }),
    ).toThrow(/must be a PEM or base64-encoded PEM key/);
    expect(() =>
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_JWT_PUBLIC_KEY:
          '-----BEGIN PUBLIC KEY-----\nnot-a-real-key\n-----END PUBLIC KEY-----',
      }),
    ).toThrow(/not a parseable public key/);
    expect(() => loadGatewayAuthConfig({ GATEWAY_JWT_PUBLIC_KEY: PUBLIC_PEM })).toThrow(
      /GATEWAY_JWT_KID/,
    );
  });

  it('parses the CORS origins: comma list, `*`, empty = disabled, garbage = fail fast', () => {
    expect(
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_CORS_ORIGINS: 'http://front.local, https://admin.local',
      }).cors,
    ).toEqual({
      enabled: true,
      origins: ['http://front.local', 'https://admin.local'],
    });
    expect(
      loadGatewayAuthConfig({ ...BASE_ENV, GATEWAY_CORS_ORIGINS: '*' }).cors,
    ).toEqual({ enabled: true, origins: ['*'] });
    expect(
      loadGatewayAuthConfig({ ...BASE_ENV, GATEWAY_CORS_ORIGINS: '  ' }).cors,
    ).toEqual({ enabled: false, origins: [] });

    // An origin must be an absolute http(s) URL with nothing attached.
    expect(() =>
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_CORS_ORIGINS: 'front.local',
      }),
    ).toThrow(/not an absolute URL/);
    expect(() =>
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_CORS_ORIGINS: 'ftp://front.local',
      }),
    ).toThrow(/http\(s\) origin/);
    expect(() =>
      loadGatewayAuthConfig({
        ...BASE_ENV,
        GATEWAY_CORS_ORIGINS: 'http://front.local/path?x=1',
      }),
    ).toThrow(/bare origin/);
  });
});
