import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_REPORTS_CASH_FLOW_RPC,
  FINANCE_REPORTS_EXPENSES_RPC,
  FINANCE_REPORTS_PROFIT_LOSS_RPC,
  FINANCE_REPORTS_TANK_COST_RPC,
  businessDateSchema,
  financeCashFlowReportSchema,
  financeExpenseReportSchema,
  financeProfitLossReportSchema,
  financeReportPeriodMessageSchema,
  financeTankCostReportSchema,
  type FinanceCashFlowReport,
  type FinanceExpenseReport,
  type FinanceProfitLossReport,
  type FinanceTankCostReport,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, REPORT_CACHE } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import {
  REPORT_CACHE_TTL_SECONDS,
  type ReportCachePort,
} from './report-cache.js';

/**
 * The finance period reports (M5.9.1): profit and loss, cash flow per account
 * and currency, expenses by category and the tank cost per produced item.
 *
 * Every route is `reports:read` only — an operator may see the numbers without
 * being allowed to book a single one — and answers from finance, which computes
 * them from `daily_metrics` and `ledger_entries` (10-finance.md rule 2). A
 * short Redis cache absorbs a dashboard refreshing the same period; the report
 * is recomputed the moment the key expires.
 */
export const reportPeriodQuery = z
  .object({ from: businessDateSchema, to: businessDateSchema })
  .strict()
  .refine((query) => query.from <= query.to, {
    message: 'from must not be after to',
    path: ['from'],
  });

type ReportPeriodQuery = z.infer<typeof reportPeriodQuery>;

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('reports')
export class ReportsController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(REPORT_CACHE) private readonly cache: ReportCachePort,
  ) {}

  @Get('profit-loss')
  @RequirePermissions('reports:read')
  @ApiOperation({ summary: 'Revenue, returns, cost of sales, expenses and profit' })
  async profitLoss(
    @Query(new ZodValidationPipe(reportPeriodQuery)) query: ReportPeriodQuery,
  ): Promise<FinanceProfitLossReport> {
    return this.report(
      'profit-loss',
      FINANCE_REPORTS_PROFIT_LOSS_RPC,
      financeProfitLossReportSchema,
      query,
    );
  }

  @Get('cash-flow')
  @RequirePermissions('reports:read')
  @ApiOperation({ summary: 'Cash flow per account and currency' })
  async cashFlow(
    @Query(new ZodValidationPipe(reportPeriodQuery)) query: ReportPeriodQuery,
  ): Promise<FinanceCashFlowReport> {
    return this.report(
      'cash-flow',
      FINANCE_REPORTS_CASH_FLOW_RPC,
      financeCashFlowReportSchema,
      query,
    );
  }

  @Get('expenses')
  @RequirePermissions('reports:read')
  @ApiOperation({ summary: 'Expenses per category' })
  async expenses(
    @Query(new ZodValidationPipe(reportPeriodQuery)) query: ReportPeriodQuery,
  ): Promise<FinanceExpenseReport> {
    return this.report(
      'expenses',
      FINANCE_REPORTS_EXPENSES_RPC,
      financeExpenseReportSchema,
      query,
    );
  }

  @Get('tank-cost')
  @RequirePermissions('reports:read')
  @ApiOperation({ summary: 'Tank cost per produced item' })
  async tankCost(
    @Query(new ZodValidationPipe(reportPeriodQuery)) query: ReportPeriodQuery,
  ): Promise<FinanceTankCostReport> {
    return this.report(
      'tank-cost',
      FINANCE_REPORTS_TANK_COST_RPC,
      financeTankCostReportSchema,
      query,
    );
  }

  /** The cached answer, or the RPC's answer kept for the next few seconds. */
  private async report<T>(
    name: string,
    queue: string,
    response: z.ZodType,
    query: ReportPeriodQuery,
  ): Promise<T> {
    const key = `reports:${name}:${query.from}:${query.to}`;

    const cached = await this.cache.get(key);
    if (cached !== null) {
      const parsed = response.safeParse(JSON.parse(cached));
      if (parsed.success) return parsed.data as T;
      // A stale shape is a cache miss, never an error: compute it again.
    }

    const report = await this.rpc.call<T>({
      queue,
      request: financeReportPeriodMessageSchema,
      payload: { from: query.from, to: query.to },
      response,
    });
    await this.cache.set(key, JSON.stringify(report), REPORT_CACHE_TTL_SECONDS);
    return report;
  }
}
