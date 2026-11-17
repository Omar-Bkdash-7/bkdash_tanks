import type {
  OpenInvoiceRow,
  OpenInvoicesMessage,
  OpenInvoicesResponse,
  SupplierStatementEntry,
  SupplierStatementMessage,
  SupplierStatementResponse,
} from '@bkdash/contracts';
import { currencyOf, decimalOf, getMoneyConfiguration } from '@bkdash/money';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The supplier statement and the aging report (M2.10, 06-procurement.md).
 *
 * A balance is per currency and is the sum of the ledger's `amount`
 * (02-conventions.md): the statement reports the balance before `from`, the
 * entries inside the window and the balance after it, so
 * `opening + sum(entries) = closing` always holds. The aging report buckets
 * what confirmed invoices still owe by how late it is, keyed on the due date
 * (or the invoice date when there is none).
 */

const DAY_MS = 24 * 60 * 60 * 1_000;

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function todayIso(): string {
  return isoDate(new Date());
}

function assertCurrency(currency: string): void {
  const config = getMoneyConfiguration();
  if (
    currency !== config.baseCurrency &&
    currency !== config.secondaryCurrency
  ) {
    throw new Error(`invalid_currency: ${currency}`);
  }
  currencyOf(currency);
}

function toEntry(row: {
  id: string;
  entryType: SupplierStatementEntry['entryType'];
  amount: { toString(): string };
  fxRate: { toString(): string };
  baseAmount: { toString(): string };
  sourceType: string;
  sourceId: string | null;
  reversalOfId: string | null;
  businessDate: Date;
  occurredAt: Date;
  note: string | null;
}): SupplierStatementEntry {
  return {
    entryId: row.id,
    entryType: row.entryType,
    amount: row.amount.toString(),
    fxRate: row.fxRate.toString(),
    baseAmount: row.baseAmount.toString(),
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    reversalOfId: row.reversalOfId,
    businessDate: isoDate(row.businessDate),
    occurredAt: row.occurredAt.toISOString(),
    note: row.note,
  };
}

type Bucket = OpenInvoiceRow['bucket'];

function bucketOf(daysOverdue: number): Bucket {
  if (daysOverdue <= 0) return 'NOT_DUE';
  if (daysOverdue <= 30) return 'DUE_1_30';
  if (daysOverdue <= 60) return 'DUE_31_60';
  if (daysOverdue <= 90) return 'DUE_61_90';
  return 'DUE_90_PLUS';
}

export class SupplierReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async statement(
    message: SupplierStatementMessage,
  ): Promise<SupplierStatementResponse> {
    try {
      assertCurrency(message.currency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }

    const supplier = await this.prisma.supplier.findUnique({
      where: { id: message.supplierId },
      select: { id: true, name: true },
    });
    if (supplier === null) {
      return { ok: false, reason: 'supplier_not_found' };
    }

    const from = message.from === undefined ? undefined : businessDateOf(message.from);
    const to = message.to === undefined ? undefined : businessDateOf(message.to);

    const window = {
      ...(from === undefined ? {} : { gte: from }),
      ...(to === undefined ? {} : { lte: to }),
    };
    const rows = await this.prisma.supplierLedgerEntry.findMany({
      where: {
        supplierId: message.supplierId,
        currency: message.currency,
        ...(Object.keys(window).length === 0 ? {} : { businessDate: window }),
      },
      orderBy: [{ businessDate: 'asc' }, { occurredAt: 'asc' }, { id: 'asc' }],
    });

    let opening = decimalOf(0);
    if (from !== undefined) {
      const before = await this.prisma.supplierLedgerEntry.aggregate({
        where: {
          supplierId: message.supplierId,
          currency: message.currency,
          businessDate: { lt: from },
        },
        _sum: { amount: true },
      });
      opening = decimalOf(before._sum.amount ?? 0);
    }

    const entries = rows.map(toEntry);
    const closing = entries.reduce(
      (sum, entry) => sum.plus(decimalOf(entry.amount)),
      opening,
    );

    return {
      ok: true,
      supplierId: supplier.id,
      supplierName: supplier.name,
      currency: message.currency,
      openingBalance: opening.toString(),
      entries,
      closingBalance: closing.toString(),
    };
  }

  async openInvoices(
    message: OpenInvoicesMessage,
  ): Promise<OpenInvoicesResponse> {
    const asOf = message.asOf ?? todayIso();
    const asOfDate = businessDateOf(asOf);

    const invoices = await this.prisma.purchaseInvoice.findMany({
      where: {
        status: 'CONFIRMED',
        paymentStatus: { not: 'PAID' },
        ...(message.supplierId === undefined
          ? {}
          : { supplierId: message.supplierId }),
        ...(message.currency === undefined
          ? {}
          : { currency: message.currency }),
      },
      orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }, { invoiceDate: 'asc' }],
      select: {
        id: true,
        docNo: true,
        supplierId: true,
        currency: true,
        invoiceDate: true,
        dueDate: true,
        total: true,
        paidAmount: true,
      },
    });

    const rows: OpenInvoiceRow[] = [];
    for (const invoice of invoices) {
      const outstanding = decimalOf(invoice.total).minus(
        decimalOf(invoice.paidAmount),
      );
      if (!outstanding.gt(0)) {
        continue;
      }
      const due = invoice.dueDate ?? invoice.invoiceDate;
      const daysOverdue = Math.floor(
        (asOfDate.getTime() - due.getTime()) / DAY_MS,
      );
      rows.push({
        invoiceId: invoice.id,
        docNo: invoice.docNo,
        supplierId: invoice.supplierId,
        currency: invoice.currency,
        invoiceDate: isoDate(invoice.invoiceDate),
        dueDate: invoice.dueDate === null ? null : isoDate(invoice.dueDate),
        total: invoice.total.toString(),
        paidAmount: invoice.paidAmount.toString(),
        outstanding: outstanding.toString(),
        daysOverdue,
        bucket: bucketOf(daysOverdue),
      });
    }

    const totals = new Map<string, ReturnType<typeof decimalOf>>();
    const buckets = new Map<Bucket, ReturnType<typeof decimalOf>>();
    for (const row of rows) {
      const amount = decimalOf(row.outstanding);
      totals.set(row.currency, (totals.get(row.currency) ?? decimalOf(0)).plus(amount));
      buckets.set(row.bucket, (buckets.get(row.bucket) ?? decimalOf(0)).plus(amount));
    }

    return {
      ok: true,
      asOf,
      rows,
      totals: [...totals.entries()].map(([currency, outstanding]) => ({
        currency,
        outstanding: outstanding.toString(),
      })),
      buckets: [...buckets.entries()].map(([bucket, outstanding]) => ({
        bucket,
        outstanding: outstanding.toString(),
      })),
    };
  }
}
