import { describe, it, expect } from 'vitest';
import {
  AUTH_LOGOUT_RPC,
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_REGISTER_RPC,
  authLogoutMessageSchema,
  authLogoutResponseSchema,
  authOtpRequestMessageSchema,
  authOtpRequestResponseSchema,
  authOtpVerifyMessageSchema,
  authOtpVerifyResponseSchema,
  authRefreshMessageSchema,
  authRefreshResponseSchema,
  authRegisterMessageSchema,
  authRegisterResponseSchema,
} from './rpc.js';
import {
  AUTH_SESSION_REVOKED_EVENT,
  AUTH_USER_REGISTERED_EVENT,
  authSessionRevokedDataSchema,
  authUserRegisteredDataSchema,
} from './events.js';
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
        refreshToken: 'eyJ.rot.fam',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
      }),
    ).toMatchObject({ ok: true, tokenType: 'Bearer' });
    // The session's rotation family rides the success only (M1.5).
    expect(
      authOtpVerifyResponseSchema.safeParse({
        ok: true,
        accessToken: 't',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
      }).success,
    ).toBe(false);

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
        refreshToken: 'r',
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

describe('auth registration / refresh / logout RPC messages (M1.5)', () => {
  it('the message names are the queue names', () => {
    expect(AUTH_REGISTER_RPC).toBe('auth.register');
    expect(AUTH_REFRESH_RPC).toBe('auth.refresh');
    expect(AUTH_LOGOUT_RPC).toBe('auth.logout');
  });

  it('accepts a minimal registration and rejects a non-E.164 phone', () => {
    const parsed = authRegisterMessageSchema.parse({
      email: 'new@example.com',
      phone: '+9647701234567',
      fullName: 'New Customer',
    });
    expect(parsed.locale).toBeUndefined();

    expect(
      authRegisterMessageSchema.safeParse({
        email: 'new@example.com',
        phone: '07701234567',
        fullName: 'X',
      }).success,
    ).toBe(false);
    expect(
      authRegisterMessageSchema.safeParse({
        email: 'new@example.com',
        phone: '+9647701234567',
        fullName: 'x'.repeat(121),
      }).success,
    ).toBe(false);
    expect(
      authRegisterMessageSchema.safeParse({
        email: 'new@example.com',
        phone: '+9647701234567',
        fullName: 'X',
        extra: true,
      }).success,
    ).toBe(false);
  });

  it('the register response is a typed success-or-duplicate union', () => {
    expect(
      authRegisterResponseSchema.parse({
        ok: true,
        userId: '018f0000-0000-7cc2-9d3e-00000000000a',
      }),
    ).toMatchObject({ ok: true });

    expect(
      authRegisterResponseSchema.parse({
        ok: false,
        reason: 'duplicate_email',
      }),
    ).toMatchObject({ ok: false, reason: 'duplicate_email' });
    expect(
      authRegisterResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
    // The success carries the id ONLY — no tokens, no roles.
    expect(
      authRegisterResponseSchema.safeParse({
        ok: true,
        userId: '018f0000-0000-7cc2-9d3e-00000000000a',
        accessToken: 't',
      }).success,
    ).toBe(false);
  });

  it('the refresh response rotates on success and closes the failure union', () => {
    expect(
      authRefreshResponseSchema.parse({
        ok: true,
        accessToken: 'a',
        refreshToken: 'r',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
      }),
    ).toMatchObject({ ok: true });
    expect(
      authRefreshResponseSchema.parse({ ok: false, reason: 'revoked' }),
    ).toMatchObject({ ok: false, reason: 'revoked' });
    expect(
      authRefreshResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
    expect(
      authRefreshResponseSchema.safeParse({
        ok: true,
        accessToken: 'a',
        refreshToken: 'r',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
        reason: 'invalid',
      }).success,
    ).toBe(false);
  });

  it('the logout response is the constant { ok: true }', () => {
    expect(authLogoutResponseSchema.parse({ ok: true })).toEqual({ ok: true });
    expect(
      authLogoutResponseSchema.safeParse({ ok: true, sid: 'x' }).success,
    ).toBe(false);
  });

  it('refresh and logout messages carry the presented token plus context', () => {
    const message = {
      refreshToken: 'x'.repeat(64),
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0',
    };
    expect(authRefreshMessageSchema.safeParse(message).success).toBe(true);
    expect(authLogoutMessageSchema.safeParse(message).success).toBe(true);
    expect(
      authRefreshMessageSchema.safeParse({ refreshToken: 'short' }).success,
    ).toBe(false);
    expect(
      authLogoutMessageSchema.safeParse({ refreshToken: 'y'.repeat(2_001) })
        .success,
    ).toBe(false);
  });
});

describe('auth catalog events (M1.5)', () => {
  it('the names follow the catalog rows', () => {
    expect(AUTH_USER_REGISTERED_EVENT).toBe('auth.user.registered.v1');
    expect(AUTH_SESSION_REVOKED_EVENT).toBe('auth.session.revoked.v1');
  });

  it('auth.user.registered data mirrors the users row', () => {
    const data = {
      userId: '018f0000-0000-7cc2-9d3e-00000000000b',
      email: 'new@example.com',
      phone: '+9647701234567',
      fullName: 'New Customer',
    };
    expect(authUserRegisteredDataSchema.parse(data)).toEqual(data);
    expect(
      authUserRegisteredDataSchema.safeParse({ ...data, extra: 1 }).success,
    ).toBe(false);
    expect(
      authUserRegisteredDataSchema.safeParse({ ...data, phone: 'nope' })
        .success,
    ).toBe(false);
  });

  it('auth.session.revoked is either a sid or a userId — never both', () => {
    expect(
      authSessionRevokedDataSchema.parse({
        sid: '018f0000-0000-7cc2-9d3e-00000000000c',
      }),
    ).toEqual({ sid: '018f0000-0000-7cc2-9d3e-00000000000c' });
    expect(
      authSessionRevokedDataSchema.parse({
        userId: '018f0000-0000-7cc2-9d3e-00000000000c',
      }),
    ).toEqual({ userId: '018f0000-0000-7cc2-9d3e-00000000000c' });
    expect(
      authSessionRevokedDataSchema.safeParse({
        sid: '018f0000-0000-7cc2-9d3e-00000000000c',
        userId: '018f0000-0000-7cc2-9d3e-00000000000d',
      }).success,
    ).toBe(false);
    expect(authSessionRevokedDataSchema.safeParse({}).success).toBe(false);
  });
});
