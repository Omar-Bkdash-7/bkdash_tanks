import { describe, it, expect } from 'vitest';
import {
  AUTH_LOGOUT_RPC,
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_REGISTER_RPC,
  AUTH_USER_CREATE_RPC,
  AUTH_USER_DELETE_RPC,
  AUTH_USER_SET_PERMISSIONS_RPC,
  AUTH_USER_SET_STATUS_RPC,
  AUTH_USERS_BY_PERMISSION_RPC,
  AUTH_USERS_LIST_RPC,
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
  authUserCreateMessageSchema,
  authUserCreateResponseSchema,
  authUserDeleteMessageSchema,
  authUserDeleteResponseSchema,
  authUserSetPermissionsMessageSchema,
  authUserSetPermissionsResponseSchema,
  authUserSetStatusMessageSchema,
  authUserSetStatusResponseSchema,
  authUserSummarySchema,
  authUsersByPermissionMessageSchema,
  authUsersByPermissionResponseSchema,
  authUsersListMessageSchema,
  authUsersListResponseSchema,
} from './rpc.js';
import {
  AUTH_SESSION_REVOKED_EVENT,
  AUTH_USER_CREATED_EVENT,
  AUTH_USER_DELETED_EVENT,
  AUTH_USER_REGISTERED_EVENT,
  AUTH_USER_STATUS_CHANGED_EVENT,
  authSessionRevokedDataSchema,
  authUserCreatedDataSchema,
  authUserDeletedDataSchema,
  authUserRegisteredDataSchema,
  authUserStatusChangedDataSchema,
} from './events.js';

const ACTOR = { actor: { userId: '018f0000-0000-7cc2-9d3e-000000000001' } };
const TARGET_ID = '018f0000-0000-7cc2-9d3e-000000000002';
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

describe('auth user-management RPC messages (M1.6)', () => {
  it('the message names are the queue names (catalog naming)', () => {
    expect(AUTH_USER_CREATE_RPC).toBe('auth.user.create');
    expect(AUTH_USER_SET_PERMISSIONS_RPC).toBe('auth.user.set-permissions');
    expect(AUTH_USER_SET_STATUS_RPC).toBe('auth.user.set-status');
    expect(AUTH_USER_DELETE_RPC).toBe('auth.user.delete');
    expect(AUTH_USERS_LIST_RPC).toBe('auth.users.list');
    expect(AUTH_USERS_BY_PERMISSION_RPC).toBe('auth.users.by-permission');
  });

  it('create STAFF: defaults, permission shape and the ADMIN refinement', () => {
    const parsed = authUserCreateMessageSchema.parse({
      ...ACTOR,
      email: 'staff@bkdash.local',
      phone: '+9647701234568',
      fullName: 'Staff Member',
      permissions: ['sales:read', 'inventory:read'],
    });
    expect(parsed.role).toBe('STAFF'); // the default
    expect(parsed.permissions).toEqual(['sales:read', 'inventory:read']);

    // The wire shape is `module:action`, ≤ 60 chars.
    expect(
      authUserCreateMessageSchema.safeParse({
        ...ACTOR,
        email: 'x@example.com',
        phone: '+9647701234568',
        fullName: 'X',
        permissions: ['Sales:read'],
      }).success,
    ).toBe(false);

    // ADMIN holds the catalog implicitly — explicit permissions are nonsense.
    expect(
      authUserCreateMessageSchema.safeParse({
        ...ACTOR,
        email: 'x@example.com',
        phone: '+9647701234568',
        fullName: 'X',
        role: 'ADMIN',
        permissions: ['sales:read'],
      }).success,
    ).toBe(false);

    // CUSTOMER accounts self-register — the management RPC creates staff.
    expect(
      authUserCreateMessageSchema.safeParse({
        ...ACTOR,
        email: 'x@example.com',
        phone: '+9647701234568',
        fullName: 'X',
        role: 'CUSTOMER',
      }).success,
    ).toBe(false);
  });

  it('the create response carries the actor check and typed duplicates', () => {
    expect(
      authUserCreateResponseSchema.parse({
        ok: true,
        userId: TARGET_ID,
      }),
    ).toMatchObject({ ok: true });
    expect(
      authUserCreateResponseSchema.parse({
        ok: false,
        reason: 'forbidden',
      }),
    ).toMatchObject({ ok: false, reason: 'forbidden' });
    expect(
      authUserCreateResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
  });

  it('set-permissions is a full replacement including the empty set', () => {
    expect(
      authUserSetPermissionsMessageSchema.parse({
        ...ACTOR,
        userId: TARGET_ID,
        permissions: [],
      }).permissions,
    ).toEqual([]);
    expect(
      authUserSetPermissionsMessageSchema.safeParse({
        ...ACTOR,
        userId: TARGET_ID,
      }).success,
    ).toBe(false); // permissions is required — replacement, not patch

    const response = {
      ok: true,
      userId: TARGET_ID,
      permissions: ['sales:read'],
    } as const;
    expect(authUserSetPermissionsResponseSchema.parse(response)).toMatchObject({
      ok: true,
    });
    expect(
      authUserSetPermissionsResponseSchema.safeParse({
        ok: false,
        reason: 'not_staff',
      }).success,
    ).toBe(true);
    expect(
      authUserSetPermissionsResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
  });

  it('set-status takes an end state and answers pending_activation', () => {
    expect(
      authUserSetStatusMessageSchema.parse({
        ...ACTOR,
        userId: TARGET_ID,
        status: 'SUSPENDED',
      }).status,
    ).toBe('SUSPENDED');
    // PENDING is NOT an end state — activation happens via the first OTP.
    expect(
      authUserSetStatusMessageSchema.safeParse({
        ...ACTOR,
        userId: TARGET_ID,
        status: 'PENDING',
      }).success,
    ).toBe(false);

    expect(
      authUserSetStatusResponseSchema.parse({
        ok: true,
        userId: TARGET_ID,
        status: 'SUSPENDED',
      }),
    ).toMatchObject({ ok: true, status: 'SUSPENDED' });
    expect(
      authUserSetStatusResponseSchema.safeParse({
        ok: false,
        reason: 'pending_activation',
      }).success,
    ).toBe(true);
    expect(
      authUserSetStatusResponseSchema.safeParse({
        ok: false,
        reason: 'exploded',
      }).success,
    ).toBe(false);
  });

  it('users.list paginates and the summary carries the effective permission set', () => {
    const parsed = authUsersListMessageSchema.parse({ ...ACTOR });
    expect(parsed).toMatchObject({ limit: 20, offset: 0 });
    expect(
      authUsersListMessageSchema.safeParse({
        ...ACTOR,
        limit: 101,
      }).success,
    ).toBe(false);

    expect(
      authUserSummarySchema.parse({
        id: TARGET_ID,
        email: 'staff@bkdash.local',
        phone: '+9647701234568',
        fullName: 'Staff Member',
        role: 'STAFF',
        status: 'ACTIVE',
        locale: 'ar',
        permissions: ['sales:read'],
      }),
    ).toMatchObject({ role: 'STAFF' });
    // Unknown enum values fail.
    expect(
      authUserSummarySchema.safeParse({
        id: TARGET_ID,
        email: 's@example.com',
        phone: '+1555000000001',
        fullName: 'X',
        role: 'SUPERUSER',
        status: 'ACTIVE',
        locale: 'ar',
        permissions: [],
      }).success,
    ).toBe(false);

    expect(
      authUsersListResponseSchema.parse({
        ok: true,
        users: [],
        total: 0,
        limit: 20,
        offset: 0,
      }),
    ).toMatchObject({ ok: true });
    expect(
      authUsersListResponseSchema.safeParse({ ok: false, reason: 'exploded' })
        .success,
    ).toBe(false);
  });

  it('by-permission is actor-less and answers the email list', () => {
    expect(
      authUsersByPermissionMessageSchema.parse({
        permission: 'sales:read',
      }).permission,
    ).toBe('sales:read');
    expect(
      authUsersByPermissionMessageSchema.safeParse({
        permission: 'sales:read',
        actor: ACTOR.actor,
      }).success,
    ).toBe(false); // .strict() — no actor on a service-to-service read

    expect(
      authUsersByPermissionResponseSchema.parse({
        ok: true,
        permission: 'sales:read',
        emails: ['staff@bkdash.local'],
      }),
    ).toMatchObject({ ok: true, emails: ['staff@bkdash.local'] });
    expect(
      authUsersByPermissionResponseSchema.safeParse({
        ok: true,
        permission: 'sales:read',
        emails: [],
        userIds: ['x'],
      }).success,
    ).toBe(false);
  });

  it('account deletion is self-scoped: userId plus audit context, no actor', () => {
    const parsed = authUserDeleteMessageSchema.parse({
      userId: TARGET_ID,
      ip: '203.0.113.7',
      userAgent: 'bkdash-app/1.0',
    });
    expect(parsed.userId).toBe(TARGET_ID);

    // A body carrying somebody else's id is not a shape this message has.
    expect(
      authUserDeleteMessageSchema.safeParse({
        userId: TARGET_ID,
        actor: ACTOR.actor,
      }).success,
    ).toBe(false);
    expect(authUserDeleteMessageSchema.safeParse({ userId: TARGET_ID, extra: 1 }).success).toBe(
      false,
    );
  });

  it('the deletion response is ok, or the two typed refusals', () => {
    expect(authUserDeleteResponseSchema.parse({ ok: true })).toEqual({
      ok: true,
    });
    expect(authUserDeleteResponseSchema.parse({ ok: false, reason: 'forbidden' })).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(authUserDeleteResponseSchema.parse({ ok: false, reason: 'not_found' })).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(
      authUserDeleteResponseSchema.safeParse({
        ok: false,
        reason: 'balance_not_zero', // sales' refusal, not auth's
      }).success,
    ).toBe(false);
  });
});

describe('auth catalog events (M1.6)', () => {
  it('the names follow the catalog rows', () => {
    expect(AUTH_USER_CREATED_EVENT).toBe('auth.user.created.v1');
    expect(AUTH_USER_STATUS_CHANGED_EVENT).toBe('auth.user.status-changed.v1');
    expect(AUTH_USER_DELETED_EVENT).toBe('auth.user.deleted.v1');
  });

  it('auth.user.created data is exactly the invitation fields', () => {
    const data = {
      userId: TARGET_ID,
      email: 'staff@bkdash.local',
      role: 'STAFF',
      locale: 'en',
    } as const;
    expect(authUserCreatedDataSchema.parse(data)).toEqual(data);
    // The catalog row has NO fullName/phone — a producer adding them is a
    // contract violation.
    expect(
      authUserCreatedDataSchema.safeParse({
        ...data,
        fullName: 'Staff Member',
      }).success,
    ).toBe(false);
    expect(
      authUserCreatedDataSchema.safeParse({ ...data, role: 'CUSTOMER' })
        .success,
    ).toBe(true); // the enum is the users-table set
  });

  it('auth.user.status-changed data carries the transition', () => {
    const data = { userId: TARGET_ID, from: 'ACTIVE', to: 'SUSPENDED' } as const;
    expect(authUserStatusChangedDataSchema.parse(data)).toEqual(data);
    expect(
      authUserStatusChangedDataSchema.safeParse({
        userId: TARGET_ID,
        from: 'PENDING',
        to: 'BANNED',
      }).success,
    ).toBe(false);
    expect(
      authUserStatusChangedDataSchema.safeParse({ userId: TARGET_ID }).success,
    ).toBe(false);
  });

  it('auth.user.deleted carries the id alone — never the erased data again', () => {
    const data = { userId: TARGET_ID } as const;
    expect(authUserDeletedDataSchema.parse(data)).toEqual(data);
    expect(
      authUserDeletedDataSchema.safeParse({
        userId: TARGET_ID,
        email: 'gone@example.com',
      }).success,
    ).toBe(false);
  });
});
