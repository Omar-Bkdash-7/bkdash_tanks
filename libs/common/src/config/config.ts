import { z } from 'zod';

/**
 * Validated application configuration (docs/design/16-libs.md):
 * schema-checked at boot, fails fast, and always includes BASE_CURRENCY,
 * SECONDARY_CURRENCY and FACTORY_TIMEZONE.
 */
export interface AppConfig {
  port: number;
  logLevel: string;
  baseCurrency: string;
  secondaryCurrency: string;
  factoryTimezone: string;
  /**
   * Multiplier on an hour of overtime (09-hr.md rule 3). Configuration, not a
   * code constant, because the factory's overtime policy changes without a
   * deployment; 1.5 is the common rate.
   */
  payrollOvertimeCoefficient: number;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const currencySchema = z
  .string()
  .trim()
  .refine((value) => /^[A-Za-z]{3}$/.test(value), {
    message: 'must be a 3-letter ISO 4217 currency code',
  })
  .transform((value) => value.toUpperCase());

const pinoLevels = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

export const envSchema = z
  .object({
    PORT: z.coerce
      .number()
      .int()
      .min(0)
      .max(65535)
      .default(3000)
      .describe('HTTP port for the application'),
    LOG_LEVEL: z.enum(pinoLevels).default('info'),
    BASE_CURRENCY: currencySchema.describe(
      'ISO 4217 code of the base (reporting/cost) currency',
    ),
    SECONDARY_CURRENCY: currencySchema.describe(
      'ISO 4217 code injected on invoices and payments',
    ),
    FACTORY_TIMEZONE: z
      .string()
      .trim()
      .refine(isValidTimeZone, {
        message: 'must be a valid IANA time zone name',
      })
      .describe('IANA time zone used to compute business dates'),
    PAYROLL_OVERTIME_COEFFICIENT: z.coerce
      .number()
      .min(1)
      .max(10)
      .default(1.5)
      .describe(
        'Multiplier on an hour of overtime when a payroll is calculated',
      ),
  })
  .refine((env) => env.BASE_CURRENCY !== env.SECONDARY_CURRENCY, {
    message: 'BASE_CURRENCY and SECONDARY_CURRENCY must differ',
    path: ['SECONDARY_CURRENCY'],
  });

export type ValidatedEnv = z.infer<typeof envSchema>;

/** DI token carrying the validated {@link AppConfig}. */
export const CONFIG = Symbol('bkdash.config');

/**
 * Parses and validates raw environment values. Throws a single aggregated
 * error listing every offending variable so boot fails fast.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(
      `Invalid environment configuration, fix before boot:\n${issues}`,
    );
  }
  const env2 = parsed.data;
  return Object.freeze({
    port: env2.PORT,
    logLevel: env2.LOG_LEVEL,
    baseCurrency: env2.BASE_CURRENCY,
    secondaryCurrency: env2.SECONDARY_CURRENCY,
    factoryTimezone: env2.FACTORY_TIMEZONE,
    payrollOvertimeCoefficient: env2.PAYROLL_OVERTIME_COEFFICIENT,
  } satisfies AppConfig);
}
