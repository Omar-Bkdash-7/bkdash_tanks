import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { loadAuthRuntimeConfig } from './auth.config.js';
import type { OtpConfig } from './otp.config.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const otpConfig: OtpConfig = {
  pepper: 'x'.repeat(32),
  codeTtlSeconds: 300,
  resendIntervalSeconds: 60,
  maxAttempts: 5,
  codeLength: 6,
};

describe('loadAuthRuntimeConfig', () => {
  it('composes OTP + token + broker in one validated pass', () => {
    const config = loadAuthRuntimeConfig({
      ...otpEnv(otpConfig),
      AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
      AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
      AUTH_JWT_KID: 'k-1',
      AUTH_RABBITMQ_URL: 'amqp://admin:pw@localhost:5672',
    });

    expect(config.otp).toEqual(otpConfig);
    expect(config.jwt.kid).toBe('k-1');
    expect(config.refresh).toEqual({ ttlSeconds: 2_592_000 }); // 30 days default
    expect(config.rabbitUrl).toContain('amqp://');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('carries the refresh TTL from its variable within the bounds', () => {
    const config = loadAuthRuntimeConfig({
      ...otpEnv(otpConfig),
      AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
      AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
      AUTH_JWT_KID: 'k-1',
      AUTH_RABBITMQ_URL: 'amqp://x',
      AUTH_REFRESH_TTL_SECONDS: '86400',
    });
    expect(config.refresh.ttlSeconds).toBe(86_400);

    expect(() =>
      loadAuthRuntimeConfig({
        ...otpEnv(otpConfig),
        AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
        AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
        AUTH_JWT_KID: 'k-1',
        AUTH_RABBITMQ_URL: 'amqp://x',
        AUTH_REFRESH_TTL_SECONDS: '599',
      }),
    ).toThrow(/AUTH_REFRESH_TTL_SECONDS/);
  });

  it('requires the broker URL — the queues and the command live there', () => {
    expect(() =>
      loadAuthRuntimeConfig({
        ...otpEnv(otpConfig),
        AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
        AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
        AUTH_JWT_KID: 'k-1',
      }),
    ).toThrow(/AUTH_RABBITMQ_URL/);
  });

  it('surfaces OTP and JWT problems with their own variable names', () => {
    expect(() =>
      loadAuthRuntimeConfig({
        AUTH_OTP_PEPPER: 'short',
        AUTH_OTP_CODE_TTL_SECONDS: '300',
        AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
        AUTH_OTP_MAX_ATTEMPTS: '5',
        AUTH_OTP_CODE_LENGTH: '6',
        AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
        AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
        AUTH_JWT_KID: 'k-1',
        AUTH_RABBITMQ_URL: 'amqp://x',
      }),
    ).toThrow(/AUTH_OTP_PEPPER/);
    expect(() =>
      loadAuthRuntimeConfig({
        ...otpEnv(otpConfig),
        AUTH_JWT_PRIVATE_KEY: PRIVATE_PEM,
        AUTH_JWT_PUBLIC_KEY: PUBLIC_PEM,
        AUTH_JWT_KID: '',
        AUTH_RABBITMQ_URL: 'amqp://x',
      }),
    ).toThrow(/AUTH_JWT_KID/);
  });
});

function otpEnv(config: OtpConfig): Record<string, string> {
  return {
    AUTH_OTP_PEPPER: config.pepper,
    AUTH_OTP_CODE_TTL_SECONDS: String(config.codeTtlSeconds),
    AUTH_OTP_RESEND_INTERVAL_SECONDS: String(config.resendIntervalSeconds),
    AUTH_OTP_MAX_ATTEMPTS: String(config.maxAttempts),
    AUTH_OTP_CODE_LENGTH: String(config.codeLength),
  };
}
