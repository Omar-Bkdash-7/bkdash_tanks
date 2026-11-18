import type { Prisma } from '../generated/prisma/client.js';

/**
 * `status_history` of docs/design/03-common-tables.md: one row per lifecycle
 * transition, on the caller's transaction so the history and the new status
 * commit or roll back together. `fromStatus` is null for the creation row
 * (`null → DRAFT` / `null → REQUESTED`), which is what makes "how did this
 * order get here" answerable from the first row on.
 */
export interface StatusTransition {
  entityType: string;
  entityId: string;
  fromStatus: string | null;
  toStatus: string;
  actorId: string | null;
  reason?: string;
}

export async function recordStatus(
  tx: Prisma.TransactionClient,
  transition: StatusTransition,
): Promise<void> {
  await tx.statusHistory.create({
    data: {
      entityType: transition.entityType,
      entityId: transition.entityId,
      fromStatus: transition.fromStatus,
      toStatus: transition.toStatus,
      actorId: transition.actorId,
      ...(transition.reason === undefined ? {} : { reason: transition.reason }),
    },
  });
}
