import { describe, it, expect } from 'vitest';
import {
  OTP_SEND_COMMAND,
  isOtpSendCommand,
  otpSendCommandSchema,
  parseOtpSendCommand,
} from './commands.js';

const valid = {
  code: '483920',
  toAddress: 'Omar@Bkdash.LOCAL',
  locale: 'ar',
  ttlSeconds: 300,
  correlationId: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d90',
};

describe('otpSendCommandSchema', () => {
  it('parses a valid command, applying ttlSeconds default and keeping the address as given', () => {
    const parsed = parseOtpSendCommand({ ...valid, ttlSeconds: undefined });

    expect(parsed.code).toBe('483920');
    expect(parsed.ttlSeconds).toBe(300);
    expect(parsed.locale).toBe('ar');
    // The address is canonicalized upstream (auth); the contract does not
    // lowercase it silently — validators validate, canonicalizers live with
    // their producers.
    expect(parsed.toAddress).toBe('Omar@Bkdash.LOCAL');
  });

  it('accepts an optional sourceEventId', () => {
    const parsed = parseOtpSendCommand({
      ...valid,
      sourceEventId: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d91',
    });
    expect(parsed.sourceEventId).toBe(
      '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d91',
    );
    expect(parseOtpSendCommand(valid).sourceEventId).toBeUndefined();
  });

  it('rejects codes that are not 4-10 digits', () => {
    expect(otpSendCommandSchema.safeParse({ ...valid, code: '123' }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, code: '12345678901' }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, code: '12a456' }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, code: '' }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, code: 483920 }).success).toBe(false);
  });

  it('rejects a malformed recipient address', () => {
    expect(otpSendCommandSchema.safeParse({ ...valid, toAddress: 'not-an-email' }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, toAddress: `${'a'.repeat(250)}@x.io` }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, toAddress: '' }).success).toBe(false);
  });

  it('rejects an unknown locale', () => {
    expect(otpSendCommandSchema.safeParse({ ...valid, locale: 'fr' }).success).toBe(false);
  });

  it('rejects ttlSeconds outside 1-3600', () => {
    expect(otpSendCommandSchema.safeParse({ ...valid, ttlSeconds: 0 }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, ttlSeconds: 3601 }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, ttlSeconds: 1.5 }).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, ttlSeconds: 3600 }).success).toBe(true);
  });

  it('rejects a missing or malformed correlationId', () => {
    const { correlationId: _dropped, ...noCorrelation } = valid;
    expect(otpSendCommandSchema.safeParse(noCorrelation).success).toBe(false);
    expect(otpSendCommandSchema.safeParse({ ...valid, correlationId: 'nope' }).success).toBe(false);
  });

  it('the type guard agrees with the parser', () => {
    expect(isOtpSendCommand(valid)).toBe(true);
    expect(isOtpSendCommand({ ...valid, code: 'x' })).toBe(false);
    expect(isOtpSendCommand(null)).toBe(false);
  });

  it('the command name is the ephemeral one of the catalog', () => {
    expect(OTP_SEND_COMMAND).toBe('notification.otp.send');
  });
});
