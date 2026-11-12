import { describe, it, expect } from 'vitest';
import {
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  authOtpRequestMessageSchema,
  authOtpRequestResponseSchema,
  authOtpVerifyMessageSchema,
  authOtpVerifyResponseSchema,
} from './rpc.js';

describe('auth OTP RPC messages', () => {
  it('the message names are the queue names', () => {
    expect(AUTH_OTP_REQUEST_RPC).toBe('auth.otp.request');
    expect(AUTH_OTP_VERIFY_RPC).toBe('auth.otp.verify');
  });

  it('accepts a minimal request message', () => {
    const parsed = authOtpRequestMessageSchema.parse({
      email: 'admin@bkdash.local',
    });
    expect(parsed.email).toBe('admin@bkdash.local');
    expect(parsed.ip).toBeUndefined();
  });

  it('accepts the audit context but caps it', () => {
    expect(
      authOtpRequestMessageSchema.safeParse({
        email: 'admin@bkdash.local',
        ip: '203.0.113.7',
        userAgent: 'Mozilla/5.0',
      }).success,
    ).toBe(true);
    expect(
      authOtpRequestMessageSchema.safeParse({
        email: 'admin@bkdash.local',
        ip: 'x'.repeat(46),
      }).success,
    ).toBe(false);
    expect(
      authOtpRequestMessageSchema.safeParse({
        email: 'admin@bkdash.local',
        userAgent: 'x'.repeat(301),
      }).success,
    ).toBe(false);
  });

  it('rejects a malformed request email', () => {
    expect(
      authOtpRequestMessageSchema.safeParse({ email: 'nope' }).success,
    ).toBe(false);
    expect(
      authOtpRequestMessageSchema.safeParse({}).success,
    ).toBe(false);
  });

  it('the request response is the constant shape of rule 3', () => {
    expect(authOtpRequestResponseSchema.parse({ ok: true })).toEqual({
      ok: true,
    });
    expect(authOtpRequestResponseSchema.safeParse({ ok: false }).success).toBe(
      false,
    );
    // Any extra field would be an enumeration leak — rejected.
    expect(
      authOtpRequestResponseSchema.safeParse({ ok: true, userId: 'x' }).success,
    ).toBe(false);
  });

  it('accepts a verify message with a 4-10 digit code', () => {
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '123456',
      }).success,
    ).toBe(true);
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '1234',
      }).success,
    ).toBe(true);
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '123',
      }).success,
    ).toBe(false);
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '12345678901',
      }).success,
    ).toBe(false);
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '12a456',
      }).success,
    ).toBe(false);
    // Unknown fields are a contract violation (strict schemas).
    expect(
      authOtpVerifyMessageSchema.safeParse({
        email: 'user@example.com',
        code: '123456',
        extra: true,
      }).success,
    ).toBe(false);
  });

  it('the verify response is a closed union', () => {
    expect(
      authOtpVerifyResponseSchema.parse({
        ok: true,
        accessToken: 'eyJ.abc.def',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
      }),
    ).toMatchObject({ ok: true, tokenType: 'Bearer' });

    expect(
      authOtpVerifyResponseSchema.parse({
        ok: false,
        reason: 'invalid',
        attemptsLeft: 4,
      }),
    ).toMatchObject({ ok: false, reason: 'invalid' });

    expect(
      authOtpVerifyResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
    // attemptsLeft rides only failures with an attempt counter.
    expect(
      authOtpVerifyResponseSchema.safeParse({
        ok: true,
        accessToken: 't',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
        attemptsLeft: 3,
      }).success,
    ).toBe(false);
    expect(
      authOtpVerifyResponseSchema.safeParse({
        ok: false,
        reason: 'locked',
        attemptsLeft: 0,
      }).success,
    ).toBe(true);
  });
});
