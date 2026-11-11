import { describe, expect, it } from 'vitest';
import { loadOtpConfig, otpConfigSchema } from './otp.config.js';

const PEPPER = 'unit-pepper-16-chars';

const loadPlusMessage = (env: Record<string, string>): string => {
  try {
    loadOtpConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error('expected loadOtpConfig to throw');
};

describe('otpConfigSchema / loadOtpConfig', () => {
  it('applies the documented defaults (5 min, 5 attempts, 60 s, 6 digits)', () => {
    const config = loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER });
    expect(config).toEqual({
      pepper: PEPPER,
      codeTtlSeconds: 300,
      resendIntervalSeconds: 60,
      maxAttempts: 5,
      codeLength: 6,
    });
  });

  it('parses numeric strings from the environment', () => {
    const config = loadOtpConfig({
      AUTH_OTP_PEPPER: PEPPER,
      AUTH_OTP_CODE_TTL_SECONDS: '120',
      AUTH_OTP_MAX_ATTEMPTS: '7',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '15',
      AUTH_OTP_CODE_LENGTH: '8',
    });
    expect(config.codeTtlSeconds).toBe(120);
    expect(config.maxAttempts).toBe(7);
    expect(config.resendIntervalSeconds).toBe(15);
    expect(config.codeLength).toBe(8);
  });

  it('trims the pepper but keeps its characters', () => {
    const config = loadOtpConfig({ AUTH_OTP_PEPPER: `  ${PEPPER}  ` });
    expect(config.pepper).toBe(PEPPER);
  });

  it('returns a frozen config', () => {
    expect(Object.isFrozen(loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER }))).toBe(
      true,
    );
  });

  it('fails fast when the pepper is missing', () => {
    expect(() => loadOtpConfig({})).toThrow('AUTH_OTP_PEPPER');
  });

  it('rejects a pepper below 16 characters', () => {
    expect(() => loadOtpConfig({ AUTH_OTP_PEPPER: 'short-pepper' })).toThrow(
      'AUTH_OTP_PEPPER',
    );
  });

  it('rejects non-integer and out-of-range numerics', () => {
    expect(() =>
      loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER, AUTH_OTP_MAX_ATTEMPTS: '2.5' }),
    ).toThrow('AUTH_OTP_MAX_ATTEMPTS');
    expect(() =>
      loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER, AUTH_OTP_MAX_ATTEMPTS: '0' }),
    ).toThrow('AUTH_OTP_MAX_ATTEMPTS');
    expect(() =>
      loadOtpConfig({ AUTH_OTP_PEPPER: PEPPER, AUTH_OTP_CODE_LENGTH: '3' }),
    ).toThrow('AUTH_OTP_CODE_LENGTH');
    expect(() =>
      loadOtpConfig({
        AUTH_OTP_PEPPER: PEPPER,
        AUTH_OTP_CODE_TTL_SECONDS: 'abc',
      }),
    ).toThrow('AUTH_OTP_CODE_TTL_SECONDS');
  });

  it('rejects a resend interval that outlives the code TTL', () => {
    const message = loadPlusMessage({
      AUTH_OTP_PEPPER: PEPPER,
      AUTH_OTP_CODE_TTL_SECONDS: '300',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '301',
    });
    expect(message).toContain('AUTH_OTP_RESEND_INTERVAL_SECONDS');
  });

  it('aggregates multiple failures into one error', () => {
    const message = loadPlusMessage({
      AUTH_OTP_MAX_ATTEMPTS: '0',
      AUTH_OTP_CODE_LENGTH: '2',
    });
    expect(message).toContain('AUTH_OTP_MAX_ATTEMPTS');
    expect(message).toContain('AUTH_OTP_CODE_LENGTH');
  });

  it('accepts the schema-equilibrium of equal TTL and resend values', () => {
    expect(
      otpConfigSchema.safeParse({
        AUTH_OTP_PEPPER: PEPPER,
        AUTH_OTP_CODE_TTL_SECONDS: '60',
        AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
      }).success,
    ).toBe(true);
  });
});
