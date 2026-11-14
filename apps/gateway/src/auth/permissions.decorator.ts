import { SetMetadata } from '@nestjs/common';
import type { Permission } from '@bkdash/common';
import { PERMISSIONS_KEY } from './auth.constants.js';

/**
 * Requires the token's `permissions` claim to include EVERY listed
 * permission (docs/design/04-auth.md permission catalog — the strings come
 * from `@bkdash/common`, the same vocabulary auth mints into the claim).
 * ADMIN tokens carry the whole catalog, so an admin passes any
 * permission guard without the guard special-casing the role.
 */
export const RequirePermissions = (
  ...permissions: Permission[]
): MethodDecorator & ClassDecorator =>
  SetMetadata(PERMISSIONS_KEY, permissions);
