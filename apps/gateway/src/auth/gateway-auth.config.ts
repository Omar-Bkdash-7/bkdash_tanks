import { createPublicKey } from 'node:crypto';
import { z } from 'zod';

/**
 * The gateway's auth runtime (docs/tasks/m1.md M1.7): the PUBLIC half of
 * the auth key pair only — the gateway verifies tokens locally with the
 * public key and the `kid`, never calling into auth (docs/design/04-auth.md)
 * — plus the configurable CORS policy (16-libs.md: configurable CORS).
 *
 * The key comes from a Secret exactly like auth's (PEM or base64-encoded
 * PEM); the `kid` and `iss` must MATCH what auth signs with — a gateway
 * pinned to the wrong `kid` would reject every live token, so the value is
 * validated here, at boot, not discovered at request time.
 */
export interface GatewayAuthConfig {
  /** PEM of the auth RSA public key (verification only). */
  publicKeyPem: string;
  /** The `kid` header the guard requires on every token. */
  kid: string;
  /** The `iss` claim the guard requires. */
  issuer: string;
  /** The CORS policy from the environment. */
  cors: GatewayCorsConfig;
}

export interface GatewayCorsConfig {
  /** False = no CORS headers at all (the secure default). */
  enabled: boolean;
  /** The allowed origins; `['*']` allows any origin. */
  origins: readonly string[];
}

/** Raw PEM or base64-encoded PEM (how a k8s Secret lands in an env var). */
function asPem(value: string, what: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed;
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) {
      return decoded.trim();
    }
  } catch {
    // fall through to the error below
  }
  throw new Error(`${what} must be a PEM or base64-encoded PEM key`);
}

const gatewayAuthSchema = z.object({
  GATEWAY_JWT_PUBLIC_KEY: z
    .string()
    .min(1, 'PEM or base64 PEM of the auth RSA public key')
    .describe('The auth public key the gateway verifies tokens with'),
  GATEWAY_JWT_KID: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('The kid header the gateway requires on every token'),
  GATEWAY_JWT_ISSUER: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .default('bkdash-auth')
    .describe('The iss claim the gateway requires (must match auth)'),
  GATEWAY_CORS_ORIGINS: z
    .string()
    .default('')
    .describe(
      'Comma-separated allowed origins, or `*` for any; empty disables CORS',
    ),
});

/** An origin is `http(s)://host[:port]` — nothing looser. */
function parseCorsOrigins(raw: string, what: string): GatewayCorsConfig {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return Object.freeze({ enabled: false, origins: [] });
  }
  if (trimmed === '*') {
    return Object.freeze({ enabled: true, origins: ['*'] });
  }
  const origins = trimmed
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
  if (origins.length === 0) {
    throw new Error(`${what} is empty after splitting on commas`);
  }
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error(`${what} entry "${origin}" is not an absolute URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(
        `${what} entry "${origin}" must be an http(s) origin`,
      );
    }
    if (url.pathname !== '/' || url.search !== '' || url.username !== '') {
      throw new Error(
        `${what} entry "${origin}" must be a bare origin (no path/query/user)`,
      );
    }
  }
  return Object.freeze({ enabled: true, origins: Object.freeze(origins) });
}

/**
 * Parses and validates the `GATEWAY_*` environment (aggregated fail-fast
 * like every loader), decodes a base64-wrapped public key PEM and refuses a
 * key that does not parse.
 */
export function loadGatewayAuthConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): GatewayAuthConfig {
  const parsed = gatewayAuthSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(
        (issue) =>
          `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      )
      .join('\n');
    throw new Error(
      `Invalid gateway environment configuration, fix before boot:\n${issues}`,
    );
  }
  const variables = parsed.data;

  const publicKeyPem = asPem(
    variables.GATEWAY_JWT_PUBLIC_KEY,
    'GATEWAY_JWT_PUBLIC_KEY',
  );
  try {
    createPublicKey(publicKeyPem);
  } catch {
    throw new Error('GATEWAY_JWT_PUBLIC_KEY is not a parseable public key PEM');
  }

  return Object.freeze({
    publicKeyPem,
    kid: variables.GATEWAY_JWT_KID,
    issuer: variables.GATEWAY_JWT_ISSUER,
    cors: parseCorsOrigins(
      variables.GATEWAY_CORS_ORIGINS,
      'GATEWAY_CORS_ORIGINS',
    ),
  } satisfies GatewayAuthConfig);
}
