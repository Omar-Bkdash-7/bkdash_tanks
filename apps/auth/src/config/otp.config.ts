import { z } from 'zod';

/**
 * Validated OTP policy (docs/tasks/m1.md M1.2, docs/design/04-auth.md
 * OTP rule 1): 6 digits, valid 5 minutes, at most 5 attempts and 60 seconds
 * between sends — every number configurable, the pepper mandatory.
 */
export interface OtpConfig {
  /**
   * Server pepper for the HMAC-SHA256 of every code. Lives only in the
   * environment; rotating it invalidates every outstanding code.
   */
  pepper: string;
  /** Seconds a issued code stays verifiable (default 300 = 5 minutes). */
  codeTtlSeconds: number;
  /** Minimum seconds between two sends to the same identity (default 60). */
  resendIntervalSeconds: number;
  /** Wrong verification attempts allowed per code (default 5). */
  maxAttempts: number;
  /** Number of digits per code (default 6). */
  codeLength: number;
}

export const otpConfigSchema = z
  .object({
    AUTH_OTP_PEPPER: z
      .string()
      .trim()
      .min(16, 'must be at least 16 characters (generate: openssl rand -hex 32)')
      .describe('Server pepper for the HMAC-SHA256 of OTP codes'),
    AUTH_OTP_CODE_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86_400)
      .default(300)
      .describe('Seconds an issued OTP stays verifiable'),
    AUTH_OTP_RESEND_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86_400)
      .default(60)
      .describe('Minimum seconds between two sends to the same identity'),
    AUTH_OTP_MAX_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(5)
      .describe('Wrong verification attempts allowed per OTP'),
    AUTH_OTP_CODE_LENGTH: z.coerce
      .number()
      .int()
      .min(4)
      .max(9)
      .default(6)
      .describe('Number of digits per OTP'),
  })
  .refine(
    (variables) =>
      variables.AUTH_OTP_RESEND_INTERVAL_SECONDS <=
      variables.AUTH_OTP_CODE_TTL_SECONDS,
    {
      message: 'must not exceed AUTH_OTP_CODE_TTL_SECONDS (a new code has to be requestable before the current one expires)',
      path: ['AUTH_OTP_RESEND_INTERVAL_SECONDS'],
    },
  );

/** DI token carrying the validated {@link OtpConfig}. */
export const OTP_CONFIG = Symbol('bkdash.otp.config');

/**
 * Parses and validates the `AUTH_OTP_*` environment variables with the same
 * fail-fast aggregation as `loadConfig` (libs/common): one error listing
 * every offending variable.
 */
export function loadOtpConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): OtpConfig {
  const parsed = otpConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(
      `Invalid OTP configuration, fix before boot:\n${issues}`,
    );
  }
  const variables = parsed.data;
  return Object.freeze({
    pepper: variables.AUTH_OTP_PEPPER,
    codeTtlSeconds: variables.AUTH_OTP_CODE_TTL_SECONDS,
    resendIntervalSeconds: variables.AUTH_OTP_RESEND_INTERVAL_SECONDS,
    maxAttempts: variables.AUTH_OTP_MAX_ATTEMPTS,
    codeLength: variables.AUTH_OTP_CODE_LENGTH,
  } satisfies OtpConfig);
}
