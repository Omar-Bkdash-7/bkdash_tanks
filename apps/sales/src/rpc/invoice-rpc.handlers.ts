import {
  parseInvoiceConfirmMessage,
  parseInvoiceCreateMessage,
  parseInvoiceGetMessage,
  parseInvoicesListMessage,
  type InvoiceConfirmResponse,
  type InvoiceCreateResponse,
  type InvoiceGetResponse,
  type InvoicesListResponse,
} from '@bkdash/contracts';
import type { InvoiceService } from '../invoices/invoice.service.js';

/**
 * Parses one invoice queue payload and delegates to the service (the order
 * handlers' convention). Permissions are gateway claims (M4.11):
 * `sales:write` for create and confirm, `sales:override-price` for a manual
 * line price and `sales:override-credit` for `overrideCredit`.
 */
export class InvoiceRpcHandlers {
  constructor(private readonly invoices: InvoiceService) {}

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
}
