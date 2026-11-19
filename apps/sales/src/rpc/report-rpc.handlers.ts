import {
  parseSalesAgingMessage,
  parseSalesExposureMessage,
  parseSalesOpeningBalanceMessage,
  parseSalesReconcileMessage,
  parseSalesStatementMessage,
  type SalesAgingResponse,
  type SalesExposureResponse,
  type SalesOpeningBalanceResponse,
  type SalesReconcileResponse,
  type SalesStatementResponse,
} from '@bkdash/contracts';
import type { CustomerReportsService } from '../reports/customer-reports.service.js';
import type { OpeningBalanceService } from '../reports/opening-balance.service.js';
import type { ReconciliationService } from '../reports/reconciliation.service.js';

/**
 * The M4.10 report queues: the statement (JSON or CSV), the aging report, the
 * current exposure, the go-live opening balance and the reconciliation job.
 * Permissions stay the gateway's (`sales:read` for the reports,
 * `sales:write` for the opening balance and the job, M4.11).
 */
export class ReportRpcHandlers {
  constructor(
    private readonly reports: CustomerReportsService,
    private readonly openings: OpeningBalanceService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  async handleStatement(raw: unknown): Promise<SalesStatementResponse> {
    return this.reports.statement(parseSalesStatementMessage(raw));
  }

  async handleAging(raw: unknown): Promise<SalesAgingResponse> {
    return this.reports.aging(parseSalesAgingMessage(raw));
  }

  async handleExposure(raw: unknown): Promise<SalesExposureResponse> {
    return this.reports.exposure(parseSalesExposureMessage(raw));
  }

  async handleOpeningBalance(
    raw: unknown,
  ): Promise<SalesOpeningBalanceResponse> {
    return this.openings.open(parseSalesOpeningBalanceMessage(raw));
  }

  async handleReconcile(raw: unknown): Promise<SalesReconcileResponse> {
    return this.reconciliation.reconcile(parseSalesReconcileMessage(raw));
  }
}
