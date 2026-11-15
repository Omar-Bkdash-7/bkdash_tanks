import { z } from 'zod';

/**
 * The auth-side rate-limit policy (docs/tasks/m1.md M1.8: "an extra limit
 * per email and phone inside auth"): per-EMAIL counters on the OTP request
 * flow, per-EMAIL and per-PHONE counters on registration — all over ONE
 * window. Keys live in the shared Redis as `rl:{scope}:{key}`.
 */
export interface AuthRateLimitConfig {
  /**
   * OTP requests per email per window (default 5): a flood of login-code
   * requests cannot drain the notification pipeline. The OTP cooldown
   * (rule 1: 60s between sends) is per issued record; this limit is the
   * wider damper over the whole window.
   */
  readonly otpEmailLimit: number;
  /**
   * Registrations per email AND per phone per window (default 5): both
   * counters count the same requests, a flood tripping either one.
   */
  readonly registerLimit: number;
  /** The window (seconds) of all auth rate limits (default 900 = 15 min). */
  readonly windowSeconds: number;
}

const rateLimitSchema = z.object({
  AUTH_OTP_EMAIL_LIMIT: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000)
    .default(5)
    .describe('OTP requests per email per window'),
  AUTH_REGISTER_LIMIT: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000)
    .default(5)
    .describe('Registrations per email and per phone per window'),
  AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(900)
    .describe('Window of the auth rate limits'),
});

/**
 * Parses and validates the `AUTH_*` rate-limit environment. Every value has
 * a default; only garbage values fail (the aggregated fail-fast pass).
 */
export function loadRateLimitConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): AuthRateLimitConfig {
  const parsed = rateLimitSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(
        (issue) =>
          `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      )
      .join('\n');
    throw new Error(
      `Invalid auth rate-limit configuration, fix before boot:\n${issues}`,
    );
  }
  return Object.freeze({
    otpEmailLimit: parsed.data.AUTH_OTP_EMAIL_LIMIT,
    registerLimit: parsed.data.AUTH_REGISTER_LIMIT,
    windowSeconds: parsed.data.AUTH_RATE_LIMIT_WINDOW_SECONDS,
  } satisfies AuthRateLimitConfig);
}
