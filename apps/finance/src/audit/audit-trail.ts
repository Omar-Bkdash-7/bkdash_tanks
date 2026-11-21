import type { Prisma } from '../generated/prisma/client.js';

/**
 * `audit_trail` of docs/design/03-common-tables.md, written for the models
 * 10-finance.md names as sensitive: an account's identity and default flag, a
 * category's name/activity, and every expense — money leaving the cashbox is the
 * thing an audit exists for. The row is written on the caller's transaction, so
 * the audit entry and the change it describes commit or roll back together.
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
