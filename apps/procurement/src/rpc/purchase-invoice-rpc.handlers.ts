import {
  parsePurchaseInvoiceCancelMessage,
  parsePurchaseInvoiceConfirmMessage,
  parsePurchaseInvoiceCreateMessage,
  parsePurchaseInvoiceGetMessage,
  parsePurchaseInvoiceUpdateMessage,
  parsePurchaseInvoiceRetryMessage,
  parsePurchaseInvoicesListMessage,
  type PurchaseInvoiceRetryResponse,
  type PurchaseInvoiceCancelResponse,
  type PurchaseInvoiceConfirmResponse,
  type PurchaseInvoiceCreateResponse,
  type PurchaseInvoiceGetResponse,
  type PurchaseInvoiceUpdateResponse,
  type PurchaseInvoicesListResponse,
} from '@bkdash/contracts';
import type { PurchaseInvoicesService } from '../purchasing/purchase-invoices.service.js';

/**
 * The six invoice queues of M2.7. Parsing in the contracts, the lifecycle in
 * the service; `async` so a `ZodError` becomes a rejection for the RpcServer.
 */
export class PurchaseInvoicesRpcHandlers {
  constructor(private readonly invoices: PurchaseInvoicesService) {}

  async handleCreate(raw: unknown): Promise<PurchaseInvoiceCreateResponse> {
    return this.invoices.create(parsePurchaseInvoiceCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<PurchaseInvoiceUpdateResponse> {
    return this.invoices.update(parsePurchaseInvoiceUpdateMessage(raw));
  }

  async handleConfirm(raw: unknown): Promise<PurchaseInvoiceConfirmResponse> {
    return this.invoices.confirm(parsePurchaseInvoiceConfirmMessage(raw));
  }

  async handleCancel(raw: unknown): Promise<PurchaseInvoiceCancelResponse> {
    return this.invoices.cancel(parsePurchaseInvoiceCancelMessage(raw));
  }

  async handleGet(raw: unknown): Promise<PurchaseInvoiceGetResponse> {
    return this.invoices.get(parsePurchaseInvoiceGetMessage(raw));
  }

  async handleRetry(raw: unknown): Promise<PurchaseInvoiceRetryResponse> {
    return this.invoices.retry(parsePurchaseInvoiceRetryMessage(raw));
  }

  async handleList(raw: unknown): Promise<PurchaseInvoicesListResponse> {
    return this.invoices.list(parsePurchaseInvoicesListMessage(raw));
  }
}
