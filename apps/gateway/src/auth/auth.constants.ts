/**
 * Metadata keys of the security decorators (docs/tasks/m1.md M1.7):
 * `@Public`, `@Roles` and `@RequirePermissions` are read by the global
 * guards through the Reflector — no auth logic ever touches the metadata
 * itself.
 */
export const IS_PUBLIC_KEY = 'bkdash.isPublic';
export const ROLES_KEY = 'bkdash.roles';
export const PERMISSIONS_KEY = 'bkdash.permissions';
