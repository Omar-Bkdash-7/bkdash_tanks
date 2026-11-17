import {
  parseOpenInvoicesMessage,
  parseReconcileMessage,
  parseSupplierOpeningBalanceMessage,
  parseSupplierStatementMessage,
  type OpenInvoicesResponse,
  type ReconcileResponse,
  type SupplierOpeningBalanceResponse,
  type SupplierStatementResponse,
} from '@bkdash/contracts';
import type { OpeningBalanceService } from '../reports/opening-balance.service.js';
import type { ReconciliationService } from '../reports/reconciliation.service.js';
import type { SupplierReportsService } from '../reports/supplier-reports.service.js';

/**
 * The four report queues of M2.10: the statement, the aging report, the
 * go-live opening balance and the reconciliation job.
 */
export class SupplierReportsRpcHandlers {
  constructor(
    private readonly reports: SupplierReportsService,
    private readonly openings: OpeningBalanceService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  async handleStatement(raw: unknown): Promise<SupplierStatementResponse> {
    return this.reports.statement(parseSupplierStatementMessage(raw));
  }

  async handleOpenInvoices(raw: unknown): Promise<OpenInvoicesResponse> {
    return this.reports.openInvoices(parseOpenInvoicesMessage(raw));
  }

  async handleOpeningBalance(
    raw: unknown,
  ): Promise<SupplierOpeningBalanceResponse> {
    return this.openings.open(parseSupplierOpeningBalanceMessage(raw));
  }

  async handleReconcile(raw: unknown): Promise<ReconcileResponse> {
    return this.reconciliation.reconcile(parseReconcileMessage(raw));
  }
}
