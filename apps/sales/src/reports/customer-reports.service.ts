import type {
  ContractAgingBucket,
  SalesAgingMessage,
  SalesAgingResponse,
  SalesExposureCustomer,
  SalesExposureMessage,
  SalesExposureResponse,
  SalesOpenInvoiceRow,
  SalesStatementEntry,
  SalesStatementMessage,
  SalesStatementResponse,
} from '@bkdash/contracts';
import { currencyOf, decimalOf, getMoneyConfiguration } from '@bkdash/money';
import type { PrismaService } from '../prisma/prisma.service.js';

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
  entryType: SalesStatementEntry['entryType'];
  amount: { toString(): string };
  fxRate: { toString(): string };
  baseAmount: { toString(): string };
  sourceType: string;
  sourceId: string | null;
  reversalOfId: string | null;
  businessDate: Date;
  occurredAt: Date;
  note: string | null;
}): SalesStatementEntry {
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

function bucketOf(daysOverdue: number): ContractAgingBucket {
  if (daysOverdue <= 0) return 'NOT_DUE';
  if (daysOverdue <= 30) return 'DUE_1_30';
  if (daysOverdue <= 60) return 'DUE_31_60';
  if (daysOverdue <= 90) return 'DUE_61_90';
  return 'DUE_90_PLUS';
}

/** One CSV field: quoted only when it has to be (RFC 4180). */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * The statement as a spreadsheet, with a running balance so a row can be read
 * on its own: `businessDate,entryType,sourceType,sourceId,amount,currency,balance`.
 * The balance starts at the statement's opening balance and follows the same
 * order the entries are reported in.
 */
function statementCsv(
  statement: Extract<SalesStatementResponse, { ok: true }>,
): string {
  const lines = [
    'businessDate,entryType,sourceType,sourceId,amount,currency,balance',
  ];
  let running = decimalOf(statement.openingBalance);
  for (const entry of statement.entries) {
    running = running.plus(decimalOf(entry.amount));
    lines.push(
      [
        entry.businessDate,
        entry.entryType,
        entry.sourceType,
        entry.sourceId ?? '',
        entry.amount,
        statement.currency,
        running.toString(),
      ]
        .map(csvField)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The customer reports of M4.10 (08-sales.md `customer_ledger_entries`,
 * rules 1 and 7, flow 5 of 13-flows.md):
 *
 * - **statement** — one currency at a time, because the design never merges
 *   two balances into one number. The balance is the sum of `amount`
 *   (rule 7), so the entries before `from` are the opening balance and
 *   `opening + sum(window) = closing`. The CSV form is the same document;
 * - **aging** — what confirmed invoices still owe, bucketed by how late it is
 *   against the due date (the invoice date when there is none), with totals
 *   per currency and per bucket. `paidAmount` is the cache of the allocations
 *   (rule 8), so `outstanding = total - paidAmount`;
 * - **exposure** — the ledger's balances per customer, converted to base with
 *   one rate (`fxRate`, BASE per secondary unit) rather than each invoice's
 *   historical rate: this is today's risk, not a period report. `headroom` is
 *   what is left of `creditLimitBase`, and `null` means no limit at all
 *   (`0` means cash only, so any balance is over it).
 */
export class CustomerReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async statement(
    message: SalesStatementMessage,
  ): Promise<SalesStatementResponse> {
    try {
      assertCurrency(message.currency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
      select: { id: true, name: true },
    });
    if (customer === null) {
      return { ok: false, reason: 'customer_not_found' };
    }

    const from =
      message.from === undefined ? undefined : businessDateOf(message.from);
    const to = message.to === undefined ? undefined : businessDateOf(message.to);
    const window = {
      ...(from === undefined ? {} : { gte: from }),
      ...(to === undefined ? {} : { lte: to }),
    };

    const rows = await this.prisma.customerLedgerEntry.findMany({
      where: {
        customerId: message.customerId,
        currency: message.currency,
        ...(Object.keys(window).length === 0 ? {} : { businessDate: window }),
      },
      orderBy: [{ businessDate: 'asc' }, { occurredAt: 'asc' }, { id: 'asc' }],
    });

    let opening = decimalOf(0);
    if (from !== undefined) {
      const before = await this.prisma.customerLedgerEntry.aggregate({
        where: {
          customerId: message.customerId,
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

    const statement: Extract<SalesStatementResponse, { ok: true }> = {
      ok: true,
      customerId: customer.id,
      customerName: customer.name,
      currency: message.currency,
      openingBalance: opening.toString(),
      entries,
      closingBalance: closing.toString(),
      format: message.format,
      csv: null,
    };
    return message.format === 'CSV'
      ? { ...statement, csv: statementCsv(statement) }
      : statement;
  }

  async aging(message: SalesAgingMessage): Promise<SalesAgingResponse> {
    const asOf = message.asOf ?? todayIso();
    const asOfDate = businessDateOf(asOf);

    const invoices = await this.prisma.invoice.findMany({
      where: {
        status: 'CONFIRMED',
        paymentStatus: { not: 'PAID' },
        ...(message.customerId === undefined
          ? {}
          : { customerId: message.customerId }),
        ...(message.currency === undefined
          ? {}
          : { currency: message.currency }),
      },
      orderBy: [
        { dueDate: { sort: 'asc', nulls: 'last' } },
        { invoiceDate: 'asc' },
      ],
      select: {
        id: true,
        invoiceNo: true,
        customerId: true,
        currency: true,
        invoiceDate: true,
        dueDate: true,
        total: true,
        paidAmount: true,
      },
    });

    const rows: SalesOpenInvoiceRow[] = [];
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
        invoiceNo: invoice.invoiceNo,
        customerId: invoice.customerId,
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
    const buckets = new Map<ContractAgingBucket, ReturnType<typeof decimalOf>>();
    for (const row of rows) {
      const amount = decimalOf(row.outstanding);
      totals.set(
        row.currency,
        (totals.get(row.currency) ?? decimalOf(0)).plus(amount),
      );
      buckets.set(
        row.bucket,
        (buckets.get(row.bucket) ?? decimalOf(0)).plus(amount),
      );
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

  async exposure(
    message: SalesExposureMessage,
  ): Promise<SalesExposureResponse> {
    const config = getMoneyConfiguration();
    let fxRate: ReturnType<typeof decimalOf> | null = null;
    if (message.fxRate !== undefined) {
      fxRate = decimalOf(message.fxRate);
      if (!fxRate.gt(0)) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
    }

    const groups = await this.prisma.customerLedgerEntry.groupBy({
      by: ['customerId', 'currency'],
      where:
        message.customerId === undefined
          ? {}
          : { customerId: message.customerId },
      _sum: { amount: true },
    });

    const balances = new Map<string, Map<string, ReturnType<typeof decimalOf>>>();
    for (const group of groups) {
      const byCurrency =
        balances.get(group.customerId) ??
        new Map<string, ReturnType<typeof decimalOf>>();
      byCurrency.set(group.currency, decimalOf(group._sum.amount ?? 0));
      balances.set(group.customerId, byCurrency);
    }

    let customerIds = [...balances.keys()];
    if (message.customerId !== undefined) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: message.customerId },
        select: { id: true },
      });
      if (customer === null) {
        return { ok: false, reason: 'customer_not_found' };
      }
      // A customer with no ledger row still reports a zero exposure.
      customerIds = [customer.id];
    }

    const hasSecondary = [...balances.values()].some((byCurrency) =>
      [...byCurrency.keys()].some(
        (currency) => currency !== config.baseCurrency,
      ),
    );
    if (hasSecondary && fxRate === null) {
      return { ok: false, reason: 'missing_fx_rate' };
    }

    const customers = await this.prisma.customer.findMany({
      where: { id: { in: customerIds } },
      select: {
        id: true,
        code: true,
        name: true,
        creditLimitBase: true,
      },
      orderBy: [{ code: 'asc' }],
    });

    const rows: SalesExposureCustomer[] = [];
    let total = decimalOf(0);
    for (const customer of customers) {
      const byCurrency = balances.get(customer.id) ?? new Map();
      let exposure = decimalOf(0);
      for (const [currency, amount] of byCurrency) {
        if (currency === config.baseCurrency) {
          exposure = exposure.plus(amount);
        } else if (currency === config.secondaryCurrency) {
          exposure = exposure.plus(amount.times(fxRate ?? decimalOf(1)));
        } else {
          // A third currency cannot be valued at this report's rate; skipping
          // it would understate the risk, so the report refuses instead.
          return { ok: false, reason: 'invalid_fx_rate' };
        }
      }
      const limit =
        customer.creditLimitBase === null
          ? null
          : decimalOf(customer.creditLimitBase.toString());
      rows.push({
        customerId: customer.id,
        code: customer.code,
        name: customer.name,
        balances: [...byCurrency.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([currency, amount]) => ({
            currency,
            amount: amount.toString(),
          })),
        exposureBase: exposure.toString(),
        creditLimitBase: limit === null ? null : limit.toString(),
        headroomBase: limit === null ? null : limit.minus(exposure).toString(),
        overLimit: limit === null ? false : exposure.gt(limit),
      });
      total = total.plus(exposure);
    }

    return {
      ok: true,
      fxRate: fxRate === null ? null : fxRate.toString(),
      customers: rows,
      totalExposureBase: total.toString(),
    };
  }
}
