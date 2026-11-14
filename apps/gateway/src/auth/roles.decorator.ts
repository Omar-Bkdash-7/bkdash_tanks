import { SetMetadata } from '@nestjs/common';
import type { UserRole } from '@bkdash/contracts';
import { ROLES_KEY } from './auth.constants.js';

/**
 * Restricts a route to the given roles (checked against the token's `role`
 * claim — docs/design/04-auth.md: ADMIN, STAFF, CUSTOMER). No `@Roles` on
 * a route means the roles guard does not restrict it.
 */
export const Roles = (...roles: UserRole[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_KEY, roles);
