import { Decimal } from 'decimal.js';
import type {
  FinanceCashFlowReport,
  FinanceExpenseReport,
  FinanceProfitLossReport,
  FinanceReportPeriodMessage,
  FinanceTankCostReport,
} from '@bkdash/contracts';
import { METRIC_KEYS } from '../metrics/metrics.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The period reports of 10-finance.md rules 2 and 3 (M5.9.1).
 *
 * Every number comes from the two sources the design names: the
 * `daily_metrics` projection (revenue, returns, cost of goods sold, expenses,
 * wages, units produced) and `ledger_entries` (the cash). Nothing here asks
 * another service, so a report is reproducible from the database alone — and a
 * `finance.metrics.rebuild` moves it only as far as the facts moved.
 *
 * The tank cost is the one report that mixes the two: materials are the costed
 * value inventory put on the run's outputs (`production.material-cost`, the
 * run's materials plus its extra cost), while fuel and wages are period totals
 * (`production.fuel-cost`, `wages.paid`) spread over the units produced, as
 * 10-finance.md rule 2 describes.
 */
export class ReportsService {
  private readonly baseCurrency: string;

  constructor(
    private readonly prisma: PrismaService,
    options: { baseCurrency: string },
  ) {
    this.baseCurrency = options.baseCurrency;
  }

  /** Rule 3: gross = revenue - returns - COGS; net also subtracts expenses and wages. */
  async profitLoss(
    period: FinanceReportPeriodMessage,
  ): Promise<FinanceProfitLossReport> {
    const totals = await this.metricTotals(period, [
      METRIC_KEYS.salesInvoiced,
      METRIC_KEYS.salesReturned,
      METRIC_KEYS.salesCogs,
      METRIC_KEYS.expensesTotal,
      METRIC_KEYS.wagesPaid,
    ]);

    const revenue = totals.get(METRIC_KEYS.salesInvoiced) ?? zero();
    const returns = totals.get(METRIC_KEYS.salesReturned) ?? zero();
    const costOfGoodsSold = totals.get(METRIC_KEYS.salesCogs) ?? zero();
    const expenses = totals.get(METRIC_KEYS.expensesTotal) ?? zero();
    // Wages are projected signed, like the ledger entry behind them (money
    // out); the report wants the cost's magnitude.
    const wages = (totals.get(METRIC_KEYS.wagesPaid) ?? zero()).abs();

    const grossProfit = revenue.minus(returns).minus(costOfGoodsSold);
    const netProfit = grossProfit.minus(expenses).minus(wages);

    return {
      ok: true,
      from: period.from,
      to: period.to,
      baseCurrency: this.baseCurrency,
      revenue: money(revenue),
      returns: money(returns),
      costOfGoodsSold: money(costOfGoodsSold),
      grossProfit: money(grossProfit),
      expenses: money(expenses),
      wages: money(wages),
      netProfit: money(netProfit),
    };
  }

  /**
   * The period's flows per account (in its own currency, with the base value of
   * the net) and per currency, plus each account's closing balance: rule 1's
   * "opening balance plus the sum of its entries", as of the period's end.
   */
  async cashFlow(
    period: FinanceReportPeriodMessage,
  ): Promise<FinanceCashFlowReport> {
    const [accounts, flows, closings] = await Promise.all([
      this.prisma.financialAccount.findMany({
        orderBy: { code: 'asc' },
        select: {
          id: true,
          code: true,
          name: true,
          type: true,
          currency: true,
          openingBalance: true,
        },
      }),
      this.prisma.$queryRawUnsafe<
        Array<{
          accountId: string;
          currency: string;
          inflow: string;
          outflow: string;
          net: string;
          netBase: string;
        }>
      >(LEDGER_FLOW_SQL, period.from, period.to),
      this.prisma.$queryRawUnsafe<Array<{ accountId: string; net: string }>>(
        LEDGER_CLOSING_SQL,
        period.to,
      ),
    ]);

    const flowByAccount = new Map(flows.map((flow) => [flow.accountId, flow]));
    const closingByAccount = new Map(
      closings.map((closing) => [closing.accountId, new Decimal(closing.net)]),
    );

    const currencies = new Map<
      string,
      { inflow: Decimal; outflow: Decimal; net: Decimal }
    >();
    let netBase = zero();

    const rows = accounts.map((account) => {
      const flow = flowByAccount.get(account.id);
      const inflow = new Decimal(flow?.inflow ?? 0);
      const outflow = new Decimal(flow?.outflow ?? 0);
      const net = new Decimal(flow?.net ?? 0);
      const base = new Decimal(flow?.netBase ?? 0);
      const opening = new Decimal(account.openingBalance.toString());
      const closing = opening.plus(closingByAccount.get(account.id) ?? zero());

      const group = currencies.get(account.currency) ?? {
        inflow: zero(),
        outflow: zero(),
        net: zero(),
      };
      group.inflow = group.inflow.plus(inflow);
      group.outflow = group.outflow.plus(outflow);
      group.net = group.net.plus(net);
      currencies.set(account.currency, group);
      netBase = netBase.plus(base);

      return {
        accountId: account.id,
        code: account.code,
        name: account.name,
        type: account.type,
        currency: account.currency,
        openingBalance: money(opening),
        inflow: money(inflow),
        outflow: money(outflow),
        net: money(net),
        netBase: money(base),
        closingBalance: money(closing),
      };
    });

    return {
      ok: true,
      from: period.from,
      to: period.to,
      baseCurrency: this.baseCurrency,
      accounts: rows,
      currencies: [...currencies.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([currency, group]) => ({
          currency,
          inflow: money(group.inflow),
          outflow: money(group.outflow),
          net: money(group.net),
        })),
      netBase: money(netBase),
    };
  }

  /** The period's `expenses.total` per category code, largest first. */
  async expensesByCategory(
    period: FinanceReportPeriodMessage,
  ): Promise<FinanceExpenseReport> {
    const groups = await this.prisma.dailyMetric.groupBy({
      by: ['dimension'],
      where: { metricKey: METRIC_KEYS.expensesTotal, date: range(period) },
      _sum: { amountBase: true },
    });

    const codes = groups.map((group) => group.dimension).filter(Boolean);
    const categories =
      codes.length === 0
        ? []
        : await this.prisma.expenseCategory.findMany({
            where: { code: { in: codes } },
            select: { id: true, code: true, name: true },
          });
    const byCode = new Map(categories.map((category) => [category.code, category]));

    const rows = groups
      .map((group) => {
        const category = byCode.get(group.dimension);
        return {
          code: group.dimension,
          name: category?.name ?? group.dimension,
          categoryId: category?.id ?? null,
          amountBase: new Decimal(group._sum.amountBase?.toString() ?? 0),
        };
      })
      .sort((left, right) => right.amountBase.comparedTo(left.amountBase));

    return {
      ok: true,
      from: period.from,
      to: period.to,
      baseCurrency: this.baseCurrency,
      rows: rows.map((row) => ({
        code: row.code,
        name: row.name,
        categoryId: row.categoryId,
        amountBase: money(row.amountBase),
      })),
      totalBase: money(
        rows.reduce((sum, row) => sum.plus(row.amountBase), zero()),
      ),
    };
  }

  /**
   * Tank cost per item: materials (inventory's costed outputs) plus the
   * period's fuel and wages, each spread by the item's share of the units
   * produced. Totals are the sum of the rows, so the table adds up to the
   * cent even where a share was rounded.
   */
  async tankCost(
    period: FinanceReportPeriodMessage,
  ): Promise<FinanceTankCostReport> {
    const [units, materials, fuel, wages] = await Promise.all([
      this.prisma.dailyMetric.groupBy({
        by: ['dimension'],
        where: { metricKey: METRIC_KEYS.productionGoodUnits, date: range(period) },
        _sum: { amount: true },
      }),
      this.prisma.dailyMetric.groupBy({
        by: ['dimension'],
        where: {
          metricKey: METRIC_KEYS.productionMaterialCost,
          date: range(period),
        },
        _sum: { amountBase: true },
      }),
      this.metricTotals(period, [METRIC_KEYS.productionFuelCost]),
      this.metricTotals(period, [METRIC_KEYS.wagesPaid]),
    ]);

    const materialByItem = new Map(
      materials.map((group) => [
        group.dimension,
        new Decimal(group._sum.amountBase?.toString() ?? 0),
      ]),
    );

    const produced = units
      .map((group) => ({
        itemId: group.dimension,
        goodUnits: new Decimal(group._sum.amount?.toString() ?? 0),
      }))
      .filter((row) => row.goodUnits.gt(0))
      .sort((left, right) => right.goodUnits.comparedTo(left.goodUnits));

    const totalUnits = produced.reduce(
      (sum, row) => sum.plus(row.goodUnits),
      zero(),
    );
    const fuelTotal = fuel.get(METRIC_KEYS.productionFuelCost) ?? zero();
    // Signed in the projection, a positive cost in the report (see profitLoss).
    const wageTotal = (wages.get(METRIC_KEYS.wagesPaid) ?? zero()).abs();

    const rows = produced.map((row) => {
      const share = totalUnits.isZero()
        ? zero()
        : row.goodUnits.dividedBy(totalUnits);
      const materialsBase = materialByItem.get(row.itemId) ?? zero();
      const fuelBase = fuelTotal.times(share).toDecimalPlaces(2);
      const wagesBase = wageTotal.times(share).toDecimalPlaces(2);
      const totalBase = materialsBase.plus(fuelBase).plus(wagesBase);

      return {
        itemId: row.itemId,
        goodUnits: row.goodUnits,
        materialsBase,
        fuelBase: round2(fuelBase),
        wagesBase: round2(wagesBase),
        totalBase,
        unitCostBase: totalBase
          .dividedBy(row.goodUnits)
          .toDecimalPlaces(6, Decimal.ROUND_HALF_UP),
      };
    });

    const sumOf = (pick: (row: (typeof rows)[number]) => Decimal): Decimal =>
      rows.reduce((sum, row) => sum.plus(pick(row)), zero());

    return {
      ok: true,
      from: period.from,
      to: period.to,
      baseCurrency: this.baseCurrency,
      rows: rows.map((row) => ({
        itemId: row.itemId,
        goodUnits: quantity(row.goodUnits),
        materialsBase: money(row.materialsBase),
        fuelBase: money(row.fuelBase),
        wagesBase: money(row.wagesBase),
        totalBase: money(row.totalBase),
        unitCostBase: row.unitCostBase.toFixed(6),
      })),
      totals: {
        goodUnits: quantity(totalUnits),
        materialsBase: money(sumOf((row) => row.materialsBase)),
        fuelBase: money(sumOf((row) => row.fuelBase)),
        wagesBase: money(sumOf((row) => row.wagesBase)),
        totalBase: money(sumOf((row) => row.totalBase)),
      },
    };
  }

  /** `amountBase` per metric key over the period, missing keys left out. */
  private async metricTotals(
    period: FinanceReportPeriodMessage,
    keys: readonly string[],
  ): Promise<Map<string, Decimal>> {
    const groups = await this.prisma.dailyMetric.groupBy({
      by: ['metricKey'],
      where: { metricKey: { in: [...keys] }, date: range(period) },
      _sum: { amountBase: true },
    });
    return new Map(
      groups.map((group) => [
        group.metricKey,
        new Decimal(group._sum.amountBase?.toString() ?? 0),
      ]),
    );
  }
}

/** The inclusive business-date range the `date` column stores as UTC midnight. */
function range(period: FinanceReportPeriodMessage): { gte: Date; lte: Date } {
  return {
    gte: new Date(`${period.from}T00:00:00.000Z`),
    lte: new Date(`${period.to}T00:00:00.000Z`),
  };
}

function zero(): Decimal {
  return new Decimal(0);
}

/** An amount as the wire wants it: two decimals, no exponent. */
function money(value: Decimal): string {
  return round2(value).toFixed(2);
}

function round2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** A quantity with at most three decimals (the stock convention). */
function quantity(value: Decimal): string {
  return value.toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toString();
}

/**
 * The period's flows per account, split into the two sides. `FILTER` keeps it
 * one round trip; a cast to text because a `dec(18,2)` sum is nulled by Prisma
 * into a Decimal whose precision is already gone.
 */
const LEDGER_FLOW_SQL = `
  SELECT
    le.account_id AS "accountId",
    le.currency AS "currency",
    COALESCE(SUM(le.amount) FILTER (WHERE le.amount > 0), 0)::text AS "inflow",
    COALESCE(SUM(le.amount) FILTER (WHERE le.amount < 0), 0)::text AS "outflow",
    COALESCE(SUM(le.amount), 0)::text AS "net",
    COALESCE(SUM(le.amount_base), 0)::text AS "netBase"
  FROM "ledger_entries" le
  WHERE le.business_date >= $1::date AND le.business_date <= $2::date
  GROUP BY le.account_id, le.currency
`;

/** Everything booked up to the period's end: the closing balance's ledger half. */
const LEDGER_CLOSING_SQL = `
  SELECT
    le.account_id AS "accountId",
    COALESCE(SUM(le.amount), 0)::text AS "net"
  FROM "ledger_entries" le
  WHERE le.business_date <= $1::date
  GROUP BY le.account_id
`;
