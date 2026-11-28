import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from './auth.constants.js';
import { IS_PUBLIC_KEY } from './auth.constants.js';
import type { UserRole } from '@bkdash/contracts';

/**
 * The roles guard (docs/tasks/m1.md M1.7): a route decorated with
 * `@Roles('ADMIN')` answers the token's `role` claim — a valid token of
 * the WRONG role is 403, not 401 (the identity is proven; it is just not
 * allowed here). Routes without `@Roles` (and `@Public` ones) pass.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.isPublic(context)) {
      return true;
    }
    const roles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!roles || roles.length === 0) {
      return true;
    }

    const claims = context.switchToHttp().getRequest().auth;
    if (!roles.includes(claims?.role as UserRole)) {
      throw new ForbiddenException({
        code: 'forbidden',
        message: `This route requires one of the roles: ${roles.join(', ')}`,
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
