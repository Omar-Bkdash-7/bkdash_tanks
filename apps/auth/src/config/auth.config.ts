import { z } from 'zod';
import { loadOtpConfig, type OtpConfig } from './otp.config.js';
import { loadTokenConfig, type TokenConfig } from '../token/token.config.js';

/**
 * The runtime environment of the auth service for the M1.4 flows: the OTP
 * policy (Redis-backed), the JWT material and the broker that carries both
 * the login RPC queues and the ephemeral `notification.otp.send` command.
 */
export interface AuthRuntimeConfig {
  otp: OtpConfig;
  jwt: TokenConfig;
  rabbitUrl: string;
}

const brokerSchema = z.object({
  AUTH_RABBITMQ_URL: z
    .string()
    .trim()
    .min(1, 'amqp://user:password@host:port')
    .describe(
      'RabbitMQ serving the auth.otp.* RPC queues and carrying the OTP command',
    ),
});

/**
 * One aggregated fail-fast pass over the auth runtime environment: broker
 * URL, OTP policy and JWT material all validated before anything boots.
 */
export function loadAuthRuntimeConfig(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): AuthRuntimeConfig {
  const parsed = brokerSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(
      `Invalid auth environment configuration, fix before boot:\n${issues}`,
    );
  }
  return Object.freeze({
    otp: loadOtpConfig(env),
    jwt: loadTokenConfig(env),
    rabbitUrl: parsed.data.AUTH_RABBITMQ_URL,
  });
}
