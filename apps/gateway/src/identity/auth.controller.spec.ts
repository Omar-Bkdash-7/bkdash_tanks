import { HttpException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthLogoutResponse,
  AuthOtpRequestResponse,
  AuthOtpVerifyResponse,
  AuthRefreshResponse,
  AuthRegisterResponse,
} from '@bkdash/contracts';
import type { AuthRpcPort } from './auth-rpc.port.js';
import { AuthController } from './auth.controller.js';

/**
 * The identity controller's HTTP mapping (docs/tasks/m1.md M1.9): each typed
 * `{ ok: false, reason }` of the auth contract lands on exactly one status of
 * the shared error envelope, and the audit context the route adds is the
 * socket's, never the client's. The transport is a hand-built fake (the
 * pattern of record in `apps/auth/src/rpc/*.spec.ts`) — no broker here.
 */

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';

type Fake = { [K in keyof AuthRpcPort]: ReturnType<typeof vi.fn> };

function fakeAuth(): { port: AuthRpcPort; fake: Fake } {
  const fake: Fake = {
    register: vi.fn(),
    requestOtp: vi.fn(),
    verifyOtp: vi.fn(),
    refresh: vi.fn(),
    logout: vi.fn(),
    createUser: vi.fn(),
    deleteAccount: vi.fn(),
    setPermissions: vi.fn(),
    setStatus: vi.fn(),
    listUsers: vi.fn(),
  };
  return { port: fake as unknown as AuthRpcPort, fake };
}

const request = {
  ip: '203.0.113.7',
  headers: { 'user-agent': 'vitest-agent' },
} as unknown as Request;

const TOKENS = {
  ok: true as const,
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  tokenType: 'Bearer' as const,
  expiresInSeconds: 900,
};

/** The status + body of a rejected HttpException. */
async function thrown(
  call: () => Promise<unknown>,
): Promise<{ status: number; body: unknown }> {
  try {
    await call();
  } catch (error) {
    const exception = error as HttpException;
    return { status: exception.getStatus(), body: exception.getResponse() };
  }
  throw new Error('expected the call to throw');
}

describe('AuthController', () => {
  it('register answers the user id and forwards the socket audit context', async () => {
    const { port, fake } = fakeAuth();
    fake.register.mockResolvedValue({
      ok: true,
      userId: SUB,
    } satisfies AuthRegisterResponse);

    const controller = new AuthController(port);
    const body = {
      email: 'new.customer@example.com',
      phone: '+9647701112223',
      fullName: 'New Customer',
      locale: 'en' as const,
    };

    await expect(controller.register(body, request)).resolves.toEqual({
      userId: SUB,
    });
    expect(fake.register).toHaveBeenCalledWith({
      ...body,
      ip: '203.0.113.7',
      userAgent: 'vitest-agent',
    });
  });

  it('register maps duplicate_email/duplicate_phone to 409 and a spent budget to 429', async () => {
    const body = {
      email: 'taken@example.com',
      phone: '+9647701112223',
      fullName: 'Taken',
    };

    const duplicate = fakeAuth();
    duplicate.fake.register.mockResolvedValue({
      ok: false,
      reason: 'duplicate_email',
    } satisfies AuthRegisterResponse);
    const conflict = await thrown(() =>
      new AuthController(duplicate.port).register(body, request),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({
      code: 'duplicate_email',
      message: 'Email already registered',
    });

    const phone = fakeAuth();
    phone.fake.register.mockResolvedValue({
      ok: false,
      reason: 'duplicate_phone',
    } satisfies AuthRegisterResponse);
    expect(
      (await thrown(() => new AuthController(phone.port).register(body, request)))
        .body,
    ).toMatchObject({ message: 'Phone already registered' });

    const limited = fakeAuth();
    limited.fake.register.mockResolvedValue({
      ok: false,
      reason: 'rate_limited',
    } satisfies AuthRegisterResponse);
    const tooMany = await thrown(() =>
      new AuthController(limited.port).register(body, request),
    );
    expect(tooMany.status).toBe(429);
    expect(tooMany.body).toMatchObject({ code: 'rate_limited' });
  });

  it('otp/request answers the constant { ok: true }', async () => {
    const { port, fake } = fakeAuth();
    fake.requestOtp.mockResolvedValue({
      ok: true,
    } satisfies AuthOtpRequestResponse);

    await expect(
      new AuthController(port).requestOtp(
        { email: 'someone@example.com' },
        request,
      ),
    ).resolves.toEqual({ ok: true });
    expect(fake.requestOtp).toHaveBeenCalledWith({
      email: 'someone@example.com',
      ip: '203.0.113.7',
      userAgent: 'vitest-agent',
    });
  });

  it('otp/verify answers the token pair, or 401 with attemptsLeft, or 429 when locked', async () => {
    const ok = fakeAuth();
    ok.fake.verifyOtp.mockResolvedValue(TOKENS satisfies AuthOtpVerifyResponse);
    await expect(
      new AuthController(ok.port).verifyOtp(
        { email: 'someone@example.com', code: '123456' },
        request,
      ),
    ).resolves.toEqual({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'Bearer',
      expiresInSeconds: 900,
    });

    const invalid = fakeAuth();
    invalid.fake.verifyOtp.mockResolvedValue({
      ok: false,
      reason: 'invalid',
      attemptsLeft: 3,
    } satisfies AuthOtpVerifyResponse);
    const unauthorized = await thrown(() =>
      new AuthController(invalid.port).verifyOtp(
        { email: 'someone@example.com', code: '000000' },
        request,
      ),
    );
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toEqual({
      code: 'invalid_code',
      message: 'Invalid or expired code',
      attemptsLeft: 3,
    });

    const locked = fakeAuth();
    locked.fake.verifyOtp.mockResolvedValue({
      ok: false,
      reason: 'locked',
    } satisfies AuthOtpVerifyResponse);
    const tooMany = await thrown(() =>
      new AuthController(locked.port).verifyOtp(
        { email: 'someone@example.com', code: '000000' },
        request,
      ),
    );
    expect(tooMany.status).toBe(429);
    expect(tooMany.body).toMatchObject({ code: 'otp_locked' });
  });

  it('otp/verify answers 401 with reason not_found (the contract vocabulary, unchanged)', async () => {
    const { port, fake } = fakeAuth();
    fake.verifyOtp.mockResolvedValue({
      ok: false,
      reason: 'not_found',
    } satisfies AuthOtpVerifyResponse);

    const failure = await thrown(() =>
      new AuthController(port).verifyOtp(
        { email: 'ghost@example.com', code: '123456' },
        request,
      ),
    );
    expect(failure.status).toBe(401);
    expect(failure.body).toEqual({
      code: 'invalid_code',
      message: 'Invalid or expired code',
    });
  });

  it('refresh answers a fresh pair, and 401 for an invalid or a revoked family', async () => {
    const ok = fakeAuth();
    ok.fake.refresh.mockResolvedValue(TOKENS satisfies AuthRefreshResponse);
    await expect(
      new AuthController(ok.port).refresh(
        { refreshToken: 'a'.repeat(40) },
        request,
      ),
    ).resolves.toMatchObject({ accessToken: 'access-token' });

    const invalid = fakeAuth();
    invalid.fake.refresh.mockResolvedValue({
      ok: false,
      reason: 'invalid',
    } satisfies AuthRefreshResponse);
    const invalidFailure = await thrown(() =>
      new AuthController(invalid.port).refresh(
        { refreshToken: 'a'.repeat(40) },
        request,
      ),
    );
    expect(invalidFailure.status).toBe(401);
    expect(invalidFailure.body).toEqual({
      code: 'invalid_token',
      message: 'Invalid refresh token',
    });

    const revoked = fakeAuth();
    revoked.fake.refresh.mockResolvedValue({
      ok: false,
      reason: 'revoked',
    } satisfies AuthRefreshResponse);
    const revokedFailure = await thrown(() =>
      new AuthController(revoked.port).refresh(
        { refreshToken: 'a'.repeat(40) },
        request,
      ),
    );
    expect(revokedFailure.status).toBe(401);
    expect(revokedFailure.body).toEqual({
      code: 'invalid_token',
      message: 'Session revoked, please sign in again',
    });
  });

  it('logout answers the constant { ok: true }', async () => {
    const { port, fake } = fakeAuth();
    fake.logout.mockResolvedValue({ ok: true } satisfies AuthLogoutResponse);

    await expect(
      new AuthController(port).logout({ refreshToken: 'a'.repeat(40) }, request),
    ).resolves.toEqual({ ok: true });
  });

  it('me returns the verified claims and refuses an unauthenticated request', () => {
    const { port } = fakeAuth();
    const controller = new AuthController(port);
    const claims = {
      sub: SUB,
      role: 'CUSTOMER' as const,
      permissions: [],
      sid: SID,
    };

    expect(controller.me(claims)).toEqual(claims);
    expect(() => controller.me(undefined)).toThrow(UnauthorizedException);
  });

  it('caps a long user agent at the contract limit and omits an absent one', async () => {
    const { port, fake } = fakeAuth();
    fake.register.mockResolvedValue({
      ok: true,
      userId: SUB,
    } satisfies AuthRegisterResponse);
    fake.requestOtp.mockResolvedValue({ ok: true } satisfies AuthOtpRequestResponse);

    await new AuthController(port).register(
      { email: 'a@example.com', phone: '+9647701112223', fullName: 'A' },
      {
        ip: '203.0.113.9',
        headers: { 'user-agent': 'x'.repeat(500) },
      } as unknown as Request,
    );
    expect(fake.register).toHaveBeenCalledWith({
      email: 'a@example.com',
      phone: '+9647701112223',
      fullName: 'A',
      ip: '203.0.113.9',
      userAgent: 'x'.repeat(300),
    });

    await new AuthController(port).requestOtp(
      { email: 'a@example.com' },
      { headers: {} } as unknown as Request,
    );
    expect(fake.requestOtp).toHaveBeenCalledWith({ email: 'a@example.com' });
  });
});
