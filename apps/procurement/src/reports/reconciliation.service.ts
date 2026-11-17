import type {
  ReconcileMessage,
  ReconcileRepair,
  ReconcileResponse,
} from '@bkdash/contracts';
import { decimalOf } from '@bkdash/money';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The reconciliation job of 06-procurement.md rule 4: `paidAmount` and
 * `paymentStatus` are caches of the invoice's ACTIVE allocations, and this
 * job repairs them when they drift.
 *
 * It is a repair, not a recount of money: the allocations are the truth, so
 * the job reads them once for every invoice and rewrites only the rows whose
 * cache disagrees. Running it twice in a row reports zero repairs the second
 * time — the test's proof that the repair is idempotent.
 */

function statusOf(
  paid: ReturnType<typeof decimalOf>,
  total: ReturnType<typeof decimalOf>,
): 'PAID' | 'PARTIAL' | 'UNPAID' {
  if (!paid.gt(0)) return 'UNPAID';
  return paid.gte(total) ? 'PAID' : 'PARTIAL';
}

export class ReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  async reconcile(message: ReconcileMessage): Promise<ReconcileResponse> {
    const invoices = await this.prisma.purchaseInvoice.findMany({
      where: {
        status: { not: 'DRAFT' },
        ...(message.supplierId === undefined
          ? {}
          : { supplierId: message.supplierId }),
      },
      select: {
        id: true,
        docNo: true,
        total: true,
        paidAmount: true,
        paymentStatus: true,
      },
    });

    const sums = await this.prisma.supplierPaymentAllocation.groupBy({
      by: ['invoiceId'],
      where: { voidedAt: null, invoiceId: { in: invoices.map((row) => row.id) } },
      _sum: { amount: true },
    });
    const paidById = new Map(
      sums.map((row) => [row.invoiceId, decimalOf(row._sum.amount ?? 0)]),
    );

    const repairs: ReconcileRepair[] = [];
    for (const invoice of invoices) {
      const actualPaid = paidById.get(invoice.id) ?? decimalOf(0);
      const storedPaid = decimalOf(invoice.paidAmount);
      const actualStatus = statusOf(actualPaid, decimalOf(invoice.total));
      if (actualPaid.eq(storedPaid) && actualStatus === invoice.paymentStatus) {
        continue;
      }
      repairs.push({
        invoiceId: invoice.id,
        docNo: invoice.docNo,
        storedPaidAmount: storedPaid.toString(),
        actualPaidAmount: actualPaid.toString(),
        storedPaymentStatus: invoice.paymentStatus,
        actualPaymentStatus: actualStatus,
      });
      await this.prisma.purchaseInvoice.update({
        where: { id: invoice.id },
        data: {
          paidAmount: actualPaid.toString(),
          paymentStatus: actualStatus,
        },
      });
    }

    return { ok: true, checked: invoices.length, repairs };
  }
}
