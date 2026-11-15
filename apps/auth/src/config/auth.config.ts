import { z } from 'zod';
import { loadOtpConfig, type OtpConfig } from './otp.config.js';
import { loadRateLimitConfig, type AuthRateLimitConfig } from './rate-limit.config.js';
import { loadTokenConfig, type TokenConfig } from '../token/token.config.js';
import { loadRefreshConfig, type RefreshConfig } from '../session/session.config.js';

/**
 * The runtime environment of the auth service for the M1.4/M1.5/M1.8 flows:
 * the OTP policy (Redis-backed), the JWT material, the refresh/rotation
 * policy, the per-identity rate limits (M1.8) and the broker that carries
 * the login RPC queues, the ephemeral `notification.otp.send` command and
 * the outbox-published events.
 */
export interface AuthRuntimeConfig {
  otp: OtpConfig;
  jwt: TokenConfig;
  refresh: RefreshConfig;
  rateLimit: AuthRateLimitConfig;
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
    refresh: loadRefreshConfig(env),
    rateLimit: loadRateLimitConfig(env),
    rabbitUrl: parsed.data.AUTH_RABBITMQ_URL,
  });
}
