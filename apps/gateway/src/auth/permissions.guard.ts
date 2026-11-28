import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@bkdash/common';
import { PERMISSIONS_KEY, IS_PUBLIC_KEY } from './auth.constants.js';

/**
 * The permissions guard (docs/tasks/m1.md M1.7): a route decorated with
 * `@RequirePermissions('sales:write')` requires EVERY listed permission in
 * the token's `permissions` claim. The claim is the single source — auth
 * resolved it at mint time (ADMIN → the whole catalog, STAFF → its rows,
 * CUSTOMER → empty), so the guard does not re-derive anything and does not
 * special-case ADMIN. A valid token without the permission is 403.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.isPublic(context)) {
      return true;
    }
    const required = this.reflector.getAllAndOverride<Permission[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required || required.length === 0) {
      return true;
    }

    const claims = context.switchToHttp().getRequest().auth;
    const held = new Set<string>(claims?.permissions ?? []);
    const missing = required.filter((permission) => !held.has(permission));
    if (missing.length > 0) {
      throw new ForbiddenException({
        code: 'forbidden',
        message: `Missing permission: ${missing.join(', ')}`,
      });
    }
    return true;
  }

  private isPublic(context: ExecutionContext): boolean {
    return this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ])!;
  }
}
