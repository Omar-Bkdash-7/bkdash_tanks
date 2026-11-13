import { ALL_PERMISSIONS, type Permission } from '@bkdash/common';

/** The closed role set of the users table (docs/design/04-auth.md). */
export type Role = 'ADMIN' | 'STAFF' | 'CUSTOMER';

/** Structural surface needed to read a STAFF user's permission rows. */
interface PermissionReader {
  userPermission: {
    findMany(args: {
      where: { userId: string };
      select: { permission: true };
    }): Promise<Array<{ permission: string }>>;
  };
}

/**
 * The permission set of one user, resolved fresh at every token mint
 * (docs/design/04-auth.md): ADMIN holds the whole catalog implicitly,
 * STAFF its `user_permissions` rows, CUSTOMER none.
 */
export async function resolveUserPermissions(
  client: PermissionReader,
  userId: string,
  role: Role,
): Promise<Permission[]> {
  if (role === 'ADMIN') {
    return [...ALL_PERMISSIONS];
  }
  if (role === 'CUSTOMER') {
    return [];
  }
  const rows = await client.userPermission.findMany({
    where: { userId },
    select: { permission: true },
  });
  return rows.map((row) => row.permission as Permission);
}
