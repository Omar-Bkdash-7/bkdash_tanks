import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALL_PERMISSIONS } from '@bkdash/common';
import type { AccessTokenClaims } from '@bkdash/contracts';
import {
  IS_PUBLIC_KEY,
  ROLES_KEY,
  PERMISSIONS_KEY,
} from './auth.constants.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { RolesGuard } from './roles.guard.js';
import { PermissionsGuard } from './permissions.guard.js';
import type { JwtVerifier } from './jwt-verifier.js';
import type { SessionRevocationStore } from '../revocation/revocation.store.js';

/**
 * The three global guards against hand-built execution contexts: the
 * behavior of every 401/403 branch, WITHOUT HTTP (the e2e proves the same
 * against a real server). M1.8 adds the revocation branches of the JWT
 * guard (sid-shaped and user-shaped revocation).
 */

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';

const CUSTOMER: AccessTokenClaims = {
  sub: SUB,
  role: 'CUSTOMER',
  permissions: [],
  sid: SID,
};
const STAFF: AccessTokenClaims = {
  sub: SUB,
  role: 'STAFF',
  permissions: ['sales:read'],
  sid: SID,
};
const ADMIN: AccessTokenClaims = {
  sub: SUB,
  role: 'ADMIN',
  permissions: [...ALL_PERMISSIONS],
  sid: SID,
};

function context(options: {
  path?: string;
  authorization?: string;
  claims?: AccessTokenClaims;
  metadata?: Record<string, unknown>;
}): { ctx: ExecutionContext; reflector: Reflector } {
  const request = {
    path: options.path ?? '/v1/somewhere',
    headers: {} as Record<string, string>,
    auth: options.claims,
  };
  if (options.authorization !== undefined) {
    request.headers['authorization'] = options.authorization;
  }
  const handler = vi.fn();
  const clazz = vi.fn();
  const ctx = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler,
    getClass: () => clazz,
  } as unknown as ExecutionContext;
  const reflector = new Reflector();
  const reflectMetadata = vi.spyOn(reflector, 'getAllAndOverride');
  reflectMetadata.mockImplementation(
    ((key: string) => options.metadata?.[key]) as never,
  );
  return { ctx, reflector };
}

describe('JwtAuthGuard', () => {
  let verifier: JwtVerifier;
  let revocations: SessionRevocationStore;

  beforeEach(() => {
    verifier = {
      verify: vi.fn(async (token: string) =>
        token === 'good' ? ADMIN : Promise.reject(new Error('bad token')),
      ),
    } as unknown as JwtVerifier;
    revocations = {
      revokeSid: vi.fn(),
      revokeUser: vi.fn(),
      isRevoked: vi.fn(async () => false),
    };
  });

  it('attaches the verified claims to request.auth and passes', async () => {
    const { ctx } = context({ authorization: 'Bearer good' });
    const guard = new JwtAuthGuard(verifier, revocations, new Reflector());

    expect(await guard.canActivate(ctx)).toBe(true);
    expect(
      (ctx.switchToHttp().getRequest() as { auth?: AccessTokenClaims }).auth,
    ).toEqual(ADMIN);
    // M1.8: every authenticated request asks the revocation store ONCE,
    // with both identities the event can revoke by.
    expect(revocations.isRevoked).toHaveBeenCalledWith(ADMIN.sid, ADMIN.sub);
  });

  it('401s a missing bearer token, a malformed header and an invalid token', async () => {
    const guard = new JwtAuthGuard(verifier, revocations, new Reflector());

    for (const authorization of [undefined, 'good', 'Basic Zm9v', 'Bearer bad']) {
      const { ctx } = context({ authorization });
      await expect(guard.canActivate(ctx)).rejects.toThrow(
        UnauthorizedException,
      );
    }
  });

  it('401s a revoked SESSION with its own message (the {sid} event shape)', async () => {
    revocations.isRevoked = vi.fn(async () => true);
    const { ctx } = context({ authorization: 'Bearer good' });
    const guard = new JwtAuthGuard(verifier, revocations, new Reflector());

    await expect(guard.canActivate(ctx)).rejects.toThrow('Session revoked');
  });

  it('passes a session whose store answers fail-open (Redis outage)', async () => {
    revocations.isRevoked = vi.fn(async () => {
      throw new Error('Redis down');
    });
    const { ctx } = context({ authorization: 'Bearer good' });
    const guard = new JwtAuthGuard(verifier, revocations, new Reflector());
    expect(await guard.canActivate(ctx)).toBe(true);
  });

  it('lets @Public routes through without any token (and without asking the store)', async () => {
    const { ctx, reflector } = context({ metadata: { [IS_PUBLIC_KEY]: true } });
    const guard = new JwtAuthGuard(verifier, revocations, reflector);
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(revocations.isRevoked).not.toHaveBeenCalled();
  });

  it('lets the health probes through by path (the shared module cannot carry @Public)', async () => {
    const { reflector } = context({});
    const guard = new JwtAuthGuard(verifier, revocations, reflector);
    for (const path of ['/health/live', '/health/ready', '/health/live/']) {
      const { ctx } = context({ path });
      expect(await guard.canActivate(ctx)).toBe(true);
    }
    // …but only the probes: any other /health-like path is guarded.
    const { ctx } = context({ path: '/health/something' });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });
});

describe('RolesGuard', () => {
  it('403s a valid token of the wrong role (identity proven, not allowed)', () => {
    const { ctx, reflector } = context({
      claims: CUSTOMER,
      metadata: { [ROLES_KEY]: ['ADMIN'] },
    });
    const guard = new RolesGuard(reflector);
    expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
  });

  it('passes the role it asks for and passes routes without @Roles', () => {
    const admin = context({
      claims: ADMIN,
      metadata: { [ROLES_KEY]: ['ADMIN'] },
    });
    expect(new RolesGuard(admin.reflector).canActivate(admin.ctx)).toBe(true);

    const open = context({ claims: CUSTOMER });
    expect(new RolesGuard(open.reflector).canActivate(open.ctx)).toBe(true);
  });

  it('passes @Public routes without a token', () => {
    const { ctx, reflector } = context({
      metadata: { [IS_PUBLIC_KEY]: true, [ROLES_KEY]: ['ADMIN'] },
    });
    expect(new RolesGuard(reflector).canActivate(ctx)).toBe(true);
  });
});

describe('PermissionsGuard', () => {
  it('403s when the claim lacks the permission, naming what is missing', () => {
    const { ctx, reflector } = context({
      claims: STAFF,
      metadata: { [PERMISSIONS_KEY]: ['sales:write'] },
    });
    const guard = new PermissionsGuard(reflector);
    expect(() => guard.canActivate(ctx)).toThrow(/Missing permission: sales:write/);
  });

  it('passes when the claim holds every required permission', () => {
    const { ctx, reflector } = context({
      claims: STAFF,
      metadata: { [PERMISSIONS_KEY]: ['sales:read'] },
    });
    expect(new PermissionsGuard(reflector).canActivate(ctx)).toBe(true);
  });

  it('passes ADMIN on any permission route through the CLAIM, not a role special-case', () => {
    const { ctx, reflector } = context({
      claims: ADMIN,
      metadata: { [PERMISSIONS_KEY]: ['payroll:pay'] },
    });
    expect(new PermissionsGuard(reflector).canActivate(ctx)).toBe(true);
  });

  it('403s a token with an empty claim set; passes routes without @RequirePermissions', () => {
    const empty = context({
      claims: CUSTOMER,
      metadata: { [PERMISSIONS_KEY]: ['inventory:read'] },
    });
    expect(() =>
      new PermissionsGuard(empty.reflector).canActivate(empty.ctx),
    ).toThrow(ForbiddenException);

    const open = context({ claims: CUSTOMER });
    expect(new PermissionsGuard(open.reflector).canActivate(open.ctx)).toBe(true);
  });

  it('passes @Public routes without a token', () => {
    const { ctx, reflector } = context({
      metadata: { [IS_PUBLIC_KEY]: true, [PERMISSIONS_KEY]: ['inventory:read'] },
    });
    expect(new PermissionsGuard(reflector).canActivate(ctx)).toBe(true);
  });
});
