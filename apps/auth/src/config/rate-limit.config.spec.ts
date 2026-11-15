import { describe, it, expect } from 'vitest';
import { loadRateLimitConfig } from './rate-limit.config.js';

describe('loadRateLimitConfig (M1.8)', () => {
  it('parses nothing into the defaults (5 / 5 / 900s)', () => {
    expect(loadRateLimitConfig({})).toEqual({
      otpEmailLimit: 5,
      registerLimit: 5,
      windowSeconds: 900,
    });
  });

  it('parses the explicit environment', () => {
    expect(
      loadRateLimitConfig({
        AUTH_OTP_EMAIL_LIMIT: '10',
        AUTH_REGISTER_LIMIT: '3',
        AUTH_RATE_LIMIT_WINDOW_SECONDS: '60',
      }),
    ).toEqual({
      otpEmailLimit: 10,
      registerLimit: 3,
      windowSeconds: 60,
    });
  });

  it('fails fast naming the offending variable', () => {
    expect(() => loadRateLimitConfig({ AUTH_OTP_EMAIL_LIMIT: '0' })).toThrow(
      /AUTH_OTP_EMAIL_LIMIT/,
    );
    expect(() =>
      loadRateLimitConfig({ AUTH_REGISTER_LIMIT: 'huge' }),
    ).toThrow(/AUTH_REGISTER_LIMIT/);
    expect(() =>
      loadRateLimitConfig({ AUTH_RATE_LIMIT_WINDOW_SECONDS: '-1' }),
    ).toThrow(/AUTH_RATE_LIMIT_WINDOW_SECONDS/);
  });
});
