import { z } from 'zod';

/**
 * Validated SMTP/broker configuration for apps/notification (M1.3,
 * docs/design/11-notification.md): Mailpit as the local default, an
 * envelope sender, and the RabbitMQ URL that carries the ephemeral
 * `notification.otp.send` command. NOTIFICATION_DATABASE_URL is validated
 * by the Prisma tooling, not here.
 */
export interface NotificationConfig {
  /** Postgres connection string of the `notifications` ledger. */
  databaseUrl: string;
  /** SMTP server (Mailpit in development, compose: host port 1025). */
  smtpHost: string;
  smtpPort: number;
  /** Envelope sender of every outgoing email. */
  smtpFrom: string;
  /** RabbitMQ that carries the ephemeral `notification.otp.send` command. */
  rabbitUrl: string;
}

export const notificationConfigSchema = z.object({
  NOTIFICATION_DATABASE_URL: z
    .string()
    .trim()
    .refine(
      (value) => /^postgres(ql)?:\/\//.test(value),
      'must be a postgres:// (or postgresql://) connection string',
    )
    .describe('Connection string of the notifications ledger database'),
  NOTIFICATION_SMTP_HOST: z
    .string()
    .trim()
    .min(1)
    .default('localhost')
    .describe('SMTP server host (Mailpit in development)'),
  NOTIFICATION_SMTP_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(1025)
    .describe('SMTP server port'),
  NOTIFICATION_SMTP_FROM: z
    .email()
    .default('no-reply@bkdash.local')
    .describe('Envelope sender of every outgoing notification email'),
  NOTIFICATION_RABBITMQ_URL: z
    .string()
    .trim()
    .min(1, 'amqp://user:password@host:port')
    .describe(
      'RabbitMQ URL carrying the ephemeral notification.otp.send command',
    ),
});

/**
 * Parses and validates raw environment values (aggregated fail-fast like
 * `loadConfig`): one pass, every problem reported, none applied silently.
 */
export function loadNotificationConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): NotificationConfig {
  const parsed = notificationConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(
      `Invalid notification environment configuration, fix before boot:\n${issues}`,
    );
  }
  const env2 = parsed.data;
  return Object.freeze({
    databaseUrl: env2.NOTIFICATION_DATABASE_URL,
    smtpHost: env2.NOTIFICATION_SMTP_HOST,
    smtpPort: env2.NOTIFICATION_SMTP_PORT,
    smtpFrom: env2.NOTIFICATION_SMTP_FROM,
    rabbitUrl: env2.NOTIFICATION_RABBITMQ_URL,
  } satisfies NotificationConfig);
}
