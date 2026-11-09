/**
 * Permission catalog — constants in code (docs/design/04-auth.md).
 *
 * STAFF accounts hold explicit permissions in `user_permissions`; ADMIN holds
 * everything implicitly; CUSTOMER holds none and sees only its own data. The
 * catalog is the single source of truth for the strings that may appear in a
 * `user_permissions.permission` column or a JWT `permissions` claim, so every
 * producer (auth's user management) and consumer (the gateway guards) shares
 * the exact same vocabulary.
 */
export const PERMISSIONS = {
  users: ['users:manage'],
  inventory: ['inventory:read', 'inventory:write', 'inventory:adjust'],
  procurement: ['procurement:read', 'procurement:write', 'procurement:pay'],
  production: ['production:read', 'production:write'],
  sales: [
    'sales:read',
    'sales:write',
    'sales:confirm',
    'sales:pay',
    'sales:void',
    'sales:override-credit',
    'sales:override-price',
  ],
  hr: ['hr:read', 'hr:write', 'payroll:approve', 'payroll:pay'],
  finance: ['finance:read', 'finance:write', 'rates:write'],
  reports: ['reports:read', 'costs:read', 'audit:read'],
} as const;

/** Design module grouping (docs/design/04-auth.md). */
export type PermissionModule = keyof typeof PERMISSIONS;

/** A single permission string, e.g. `sales:override-credit`. */
export type Permission = (typeof PERMISSIONS)[PermissionModule][number];

/** Every catalog permission, flat — e.g. for seeding or validation. */
export const ALL_PERMISSIONS: readonly Permission[] = Object.values(
  PERMISSIONS,
).flat();

const KNOWN_PERMISSIONS: ReadonlySet<string> = new Set(ALL_PERMISSIONS);

/**
 * Whether `value` is a catalog permission. Guards every boundary that accepts
 * a permission string (RPC validation in M1.6, JWT claim checks in the
 * gateway) against typos and invented permissions.
 */
export function isPermission(value: string): value is Permission {
  return KNOWN_PERMISSIONS.has(value);
}
