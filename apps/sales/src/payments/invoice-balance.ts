import { decimalOf } from '@bkdash/money';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * `paidAmount` and `paymentStatus` are a cache of the invoice's ACTIVE
 * allocations (08-sales.md rule 8), recomputed from the rows rather than
 * incremented so a payment and a void run the same code.
 *
 * The invoice row is the serialization point of the allocation rule: a
 * concurrent payment or void holds it from its own targets until its recompute
 * commits, so this aggregate always sees the complete picture — a
 * read-then-write without the lock could lose the competitor's uncommitted
 * allocation. The rejection path of the saga already holds the lock; taking it
 * again inside the same transaction is free.
 */
export async function recomputeInvoicePaid(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  actorId: string | null,
): Promise<void> {
  await tx.$queryRawUnsafe(
    'SELECT id FROM invoices WHERE id = $1::uuid FOR UPDATE',
    invoiceId,
  );
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { total: true },
  });
  if (invoice === null) {
    return;
  }
  const active = await tx.paymentAllocation.aggregate({
    where: { invoiceId, voidedAt: null },
    _sum: { amount: true },
  });
  const paid = decimalOf(active._sum.amount ?? 0);
  const paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' = paid.gt(0)
    ? paid.gte(decimalOf(invoice.total))
      ? 'PAID'
      : 'PARTIAL'
    : 'UNPAID';
  await tx.invoice.update({
    where: { id: invoiceId },
    data: {
      paidAmount: paid.toString(),
      paymentStatus,
      ...(actorId === null ? {} : { updatedBy: actorId }),
    },
  });
}
