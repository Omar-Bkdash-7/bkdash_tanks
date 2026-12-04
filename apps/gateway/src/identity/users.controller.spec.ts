import { HttpException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type {
  AccessTokenClaims,
  AuthUserCreateResponse,
  AuthUserSetPermissionsResponse,
  AuthUserSetStatusResponse,
  AuthUsersListResponse,
} from '@bkdash/contracts';
import type { AuthRpcPort } from './auth-rpc.port.js';
import { UsersController } from './users.controller.js';

/**
 * The admin surface of M1.9: the ACTOR of every message is the verified
 * token's `sub` (never a body field), and auth's typed reasons map onto
 * 403/404/409. The ADMIN role check itself is a guard, exercised end-to-end
 * in `apps/gateway/test/identity.e2e-spec.ts`; here the controller is built
 * with the claims a passing guard would have attached.
 */

const ADMIN = '018f0000-0000-7cc2-9d3e-0000000000a1';
const TARGET = '018f0000-0000-7cc2-9d3e-0000000000a2';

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

const claims: AccessTokenClaims = {
  sub: ADMIN,
  role: 'ADMIN',
  permissions: ['users:manage'],
  sid: '018f0000-0000-7cc2-9d3e-0000000000a3',
};

const request = {
  ip: '203.0.113.7',
  headers: { 'user-agent': 'vitest-agent' },
} as unknown as Request;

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

describe('UsersController', () => {
  it('create sends the TOKEN sub as the actor, never a client-supplied one', async () => {
    const { port, fake } = fakeAuth();
    fake.createUser.mockResolvedValue({
      ok: true,
      userId: TARGET,
    } satisfies AuthUserCreateResponse);

    const body = {
      email: 'new.staff@example.com',
      phone: '+9647701112224',
      fullName: 'New Staff Member',
      role: 'STAFF' as const,
      permissions: ['sales:read'],
    };
    await expect(
      new UsersController(port).create(body, claims, request),
    ).resolves.toEqual({ userId: TARGET });

    expect(fake.createUser).toHaveBeenCalledWith({
      actor: { userId: ADMIN },
      ...body,
      ip: '203.0.113.7',
      userAgent: 'vitest-agent',
    });
  });

  it('create maps forbidden to 403 and the duplicates to 409', async () => {
    const forbidden = fakeAuth();
    forbidden.fake.createUser.mockResolvedValue({
      ok: false,
      reason: 'forbidden',
    } satisfies AuthUserCreateResponse);
    const body = {
      email: 'new.staff@example.com',
      phone: '+9647701112224',
      fullName: 'New Staff Member',
      role: 'STAFF' as const,
    };
    const refused = await thrown(() =>
      new UsersController(forbidden.port).create(body, claims, request),
    );
    expect(refused.status).toBe(403);

    const duplicate = fakeAuth();
    duplicate.fake.createUser.mockResolvedValue({
      ok: false,
      reason: 'duplicate_phone',
    } satisfies AuthUserCreateResponse);
    const conflict = await thrown(() =>
      new UsersController(duplicate.port).create(body, claims, request),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ message: 'Phone already registered' });
  });

  it('list answers the page without the RPC ok discriminator', async () => {
    const { port, fake } = fakeAuth();
    const user = {
      id: TARGET,
      email: 'new.customer@example.com',
      phone: '+9647701112223',
      fullName: 'New Customer',
      role: 'CUSTOMER' as const,
      status: 'ACTIVE' as const,
      locale: 'en' as const,
      permissions: [],
    };
    fake.listUsers.mockResolvedValue({
      ok: true,
      users: [user],
      total: 1,
      limit: 20,
      offset: 0,
    } satisfies AuthUsersListResponse);

    await expect(
      new UsersController(port).list({ limit: 20, offset: 0 }, claims),
    ).resolves.toEqual({ users: [user], total: 1, limit: 20, offset: 0 });
    expect(fake.listUsers).toHaveBeenCalledWith({
      actor: { userId: ADMIN },
      limit: 20,
      offset: 0,
    });
  });

  it('list maps a refused actor to 403', async () => {
    const { port, fake } = fakeAuth();
    fake.listUsers.mockResolvedValue({
      ok: false,
      reason: 'forbidden',
    } satisfies AuthUsersListResponse);

    expect(
      (await thrown(() => new UsersController(port).list({ limit: 20, offset: 0 }, claims)))
        .status,
    ).toBe(403);
  });

  it('setPermissions maps not_found to 404 and not_staff to 409', async () => {
    const ok = fakeAuth();
    ok.fake.setPermissions.mockResolvedValue({
      ok: true,
      userId: TARGET,
      permissions: ['sales:read', 'sales:write'],
    } satisfies AuthUserSetPermissionsResponse);
    await expect(
      new UsersController(ok.port).setPermissions(
        TARGET,
        { permissions: ['sales:read', 'sales:write'] },
        claims,
        request,
      ),
    ).resolves.toEqual({
      userId: TARGET,
      permissions: ['sales:read', 'sales:write'],
    });

    const missing = fakeAuth();
    missing.fake.setPermissions.mockResolvedValue({
      ok: false,
      reason: 'not_found',
    } satisfies AuthUserSetPermissionsResponse);
    expect(
      (
        await thrown(() =>
          new UsersController(missing.port).setPermissions(
            TARGET,
            { permissions: [] },
            claims,
            request,
          ),
        )
      ).status,
    ).toBe(404);

    const notStaff = fakeAuth();
    notStaff.fake.setPermissions.mockResolvedValue({
      ok: false,
      reason: 'not_staff',
    } satisfies AuthUserSetPermissionsResponse);
    const conflict = await thrown(() =>
      new UsersController(notStaff.port).setPermissions(
        TARGET,
        { permissions: [] },
        claims,
        request,
      ),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'not_staff' });
  });

  it('setStatus maps pending_activation to 409 and an unknown user to 404', async () => {
    const ok = fakeAuth();
    ok.fake.setStatus.mockResolvedValue({
      ok: true,
      userId: TARGET,
      status: 'SUSPENDED',
    } satisfies AuthUserSetStatusResponse);
    await expect(
      new UsersController(ok.port).setStatus(
        TARGET,
        { status: 'SUSPENDED' },
        claims,
        request,
      ),
    ).resolves.toEqual({ userId: TARGET, status: 'SUSPENDED' });

    const pending = fakeAuth();
    pending.fake.setStatus.mockResolvedValue({
      ok: false,
      reason: 'pending_activation',
    } satisfies AuthUserSetStatusResponse);
    const conflict = await thrown(() =>
      new UsersController(pending.port).setStatus(
        TARGET,
        { status: 'ACTIVE' },
        claims,
        request,
      ),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'pending_activation' });

    const missing = fakeAuth();
    missing.fake.setStatus.mockResolvedValue({
      ok: false,
      reason: 'not_found',
    } satisfies AuthUserSetStatusResponse);
    expect(
      (
        await thrown(() =>
          new UsersController(missing.port).setStatus(
            TARGET,
            { status: 'SUSPENDED' },
            claims,
            request,
          ),
        )
      ).status,
    ).toBe(404);
  });

  it('a route reached without verified claims refuses instead of trusting the body', async () => {
    const { port } = fakeAuth();
    await expect(
      new UsersController(port).list({ limit: 20, offset: 0 }, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
