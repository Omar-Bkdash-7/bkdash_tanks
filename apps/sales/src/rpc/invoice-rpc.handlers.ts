import {
  parseInvoiceConfirmMessage,
  parseInvoiceCreateMessage,
  parseInvoiceGetMessage,
  parseInvoiceMonitorMessage,
  parseInvoicesListMessage,
  parseSalesInvoiceCancelMessage,
  type InvoiceConfirmResponse,
  type InvoiceCreateResponse,
  type InvoiceGetResponse,
  type InvoiceMonitorResponse,
  type InvoicesListResponse,
  type SalesInvoiceCancelResponse,
} from '@bkdash/contracts';
import type { InvoiceService } from '../invoices/invoice.service.js';
import type { InvoiceSagaService } from '../invoices/invoice-saga.service.js';

/**
 * Parses one invoice queue payload and delegates to the service (the order
 * handlers' convention). Permissions are gateway claims (M4.11):
 * `sales:write` for create, confirm and the monitor, `sales:override-price`
 * for a manual line price and `sales:override-credit` for `overrideCredit`.
 */
export class InvoiceRpcHandlers {
  constructor(
    private readonly invoices: InvoiceService,
    private readonly saga: InvoiceSagaService,
  ) {}

  async handleCreate(raw: unknown): Promise<InvoiceCreateResponse> {
    return this.invoices.create(parseInvoiceCreateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<InvoiceGetResponse> {
    return this.invoices.get(parseInvoiceGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<InvoicesListResponse> {
    return this.invoices.list(parseInvoicesListMessage(raw));
  }

  async handleConfirm(raw: unknown): Promise<InvoiceConfirmResponse> {
    return this.invoices.confirm(parseInvoiceConfirmMessage(raw));
  }

  /** The stuck-invoice monitor (flow 1 step 5), called by a CronJob. */
  async handleMonitor(raw: unknown): Promise<InvoiceMonitorResponse> {
    return this.saga.monitor(parseInvoiceMonitorMessage(raw));
  }

  /** Cancels a confirmed invoice (M4.9, 08-sales.md rule 4). */
  async handleCancel(raw: unknown): Promise<SalesInvoiceCancelResponse> {
    return this.invoices.cancel(parseSalesInvoiceCancelMessage(raw));
  }
}
