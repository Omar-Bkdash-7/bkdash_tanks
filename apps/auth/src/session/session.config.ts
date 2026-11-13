import { z } from 'zod';

/**
 * The session/rotation policy (docs/design/04-auth.md session rule 5): the
 * refresh token rotates on every use and lives `ttlSeconds` — the DESIGN
 * fixes no number, so it is configurable; the default is 30 days.
 */
export interface RefreshConfig {
  /** How long a freshly minted refresh token stays usable. */
  ttlSeconds: number;
}

const refreshVariablesSchema = z.object({
  AUTH_REFRESH_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(600, 'at least 10 minutes')
    .max(7_776_000, 'at most 90 days')
    .default(2_592_000)
    .describe('Refresh-token lifetime; rotates on every use'),
});

/**
 * Parses and validates the `AUTH_REFRESH_*` environment variables
 * (fail-fast, same discipline as `loadTokenConfig`).
 */
export function loadRefreshConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): RefreshConfig {
  const parsed = refreshVariablesSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid refresh configuration, fix before boot:\n${issues}`);
  }
  return Object.freeze({
    ttlSeconds: parsed.data.AUTH_REFRESH_TTL_SECONDS,
  } satisfies RefreshConfig);
}
