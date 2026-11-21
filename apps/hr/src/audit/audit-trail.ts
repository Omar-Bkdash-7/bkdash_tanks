import type { Prisma } from '../generated/prisma/client.js';

/**
 * `audit_trail` of docs/design/03-common-tables.md: written for sensitive
 * models only, and in hr that is what 09-hr.md names — the pay data on a
 * worker (its `payType`, its `payCurrency`) and every rate row added to the pay
 * history. The row is written on the caller's transaction, so the audit entry
 * and the change it describes commit or roll back together.
 *
 * `changes` is `{ field: [old, new] }` (03-common-tables.md); a create has
 * `[null, value]`.
 */

export type AuditActionName = 'CREATE' | 'UPDATE' | 'DELETE';

export interface AuditEntry {
  entityType: string;
  entityId: string;
  action: AuditActionName;
  changes: Record<string, [unknown, unknown]>;
  /** null for a system path (a consumer or a job). */
  actorId: string | null;
}

export async function recordAudit(
  tx: Prisma.TransactionClient,
  entry: AuditEntry,
): Promise<void> {
  await tx.auditTrail.create({
    data: {
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      changes: entry.changes as Prisma.InputJsonValue,
      actorId: entry.actorId,
    },
  });
}
