import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * `audit_trail` of docs/design/03-common-tables.md: written for sensitive
 * models only, and in sales that is what 08-sales.md names — prices and
 * credit limits. The row is written on the caller's transaction, so the audit
 * entry and the change it describes commit or roll back together.
 *
 * `changes` is `{ field: [old, new] }` (03-common-tables.md); a create has
 * `[null, value]` and a delete `[value, null]`.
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

/** True when the two optional decimals are the same value (1.0 == 1.000). */
export function sameDecimal(
  left: string | null,
  right: string | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  // Strings of dec(18,2) compare exactly through Decimal; a Number would lose
  // digits on an 18-digit amount.
  return new Decimal(left).equals(new Decimal(right));
}
