import {
  createPrivateKey,
  createPublicKey,
} from 'node:crypto';
import { z } from 'zod';

/**
 * Validated JWT material for the auth service (docs/tasks/m1.md M1.4;
 * docs/design/04-auth.md session rule 4): an asymmetric key pair with a
 * `kid`, from a Secret — in the cluster a k8s Secret (mounted or
 * base64-injected), locally environment variables.
 *
 * The public key alone verifies (the M1.7 gateway never sees the private
 * key); the private key signs. The loader fails fast on a pair mismatch —
 * a copy-pasted key from another environment must never reach a token.
 */
export interface TokenConfig {
  /** PEM of the RSA private key (RS256 signing). */
  privateKeyPem: string;
  /** PEM of the matching RSA public key (local verification). */
  publicKeyPem: string;
  /** `kid` header value — selects the key when several exist. */
  kid: string;
  /** Access-token lifetime in seconds (design: 10 to 15 minutes). */
  ttlSeconds: number;
  /** `iss` claim of every issued token. */
  issuer: string;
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
      return decoded;
    }
  } catch {
    // fall through to the error below
  }
  throw new Error(`${what} must be a PEM or base64-encoded PEM key`);
}

/** Derives the public key of `privateKeyPem` as canonical PEM text. */
function publicKeyOf(privateKeyPem: string): string {
  return createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: 'spki', format: 'pem' })
    .toString()
    .trim();
}

const tokenVariablesSchema = z.object({
  AUTH_JWT_PRIVATE_KEY: z
    .string()
    .min(1, 'PEM or base64 PEM of the RSA private key')
    .describe('RS256 signing key (PEM or base64-encoded PEM, from a Secret)'),
  AUTH_JWT_PUBLIC_KEY: z
    .string()
    .min(1, 'PEM or base64 PEM of the RSA public key')
    .describe('RS256 verification key (gateway-verifiable, PEM or base64)'),
  AUTH_JWT_KID: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Key id carried in the JWT header for key selection'),
  AUTH_JWT_ACCESS_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(600)
    .max(900)
    .default(900)
    .describe('Access-token lifetime; the design fixes 10 to 15 minutes'),
  AUTH_JWT_ISSUER: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .default('bkdash-auth')
    .describe('iss claim of every issued token'),
});

/**
 * Parses and validates the `AUTH_JWT_*` environment variables (aggregated
 * fail-fast like `loadConfig`), decodes base64-wrapped PEMs, and refuses a
 * key pair whose halves do not belong together.
 */
export function loadTokenConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): TokenConfig {
  const parsed = tokenVariablesSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid token configuration, fix before boot:\n${issues}`);
  }
  const variables = parsed.data;

  const privateKeyPem = asPem(variables.AUTH_JWT_PRIVATE_KEY, 'AUTH_JWT_PRIVATE_KEY');
  const publicKeyPem = asPem(variables.AUTH_JWT_PUBLIC_KEY, 'AUTH_JWT_PUBLIC_KEY');

  try {
    createPrivateKey(privateKeyPem);
  } catch {
    throw new Error('AUTH_JWT_PRIVATE_KEY is not a parseable private key PEM');
  }

  if (publicKeyOf(privateKeyPem) !== publicKeyPem.trim()) {
    throw new Error(
      'AUTH_JWT_PUBLIC_KEY does not match AUTH_JWT_PRIVATE_KEY — a token ' +
        'signed with one half would not verify with the other',
    );
  }

  return Object.freeze({
    privateKeyPem,
    publicKeyPem,
    kid: variables.AUTH_JWT_KID,
    ttlSeconds: variables.AUTH_JWT_ACCESS_TTL_SECONDS,
    issuer: variables.AUTH_JWT_ISSUER,
  } satisfies TokenConfig);
}
