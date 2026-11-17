import {
  parseSupplierPaymentCreateMessage,
  parseSupplierPaymentGetMessage,
  parseSupplierPaymentVoidMessage,
  parseSupplierPaymentsListMessage,
  type SupplierPaymentCreateResponse,
  type SupplierPaymentGetResponse,
  type SupplierPaymentVoidResponse,
  type SupplierPaymentsListResponse,
} from '@bkdash/contracts';
import type { SupplierPaymentsService } from '../payments/supplier-payments.service.js';

/**
 * The four payment queues of M2.9. Parsing in the contracts, the money in the
 * service; `async` so a `ZodError` becomes a rejection for the RpcServer.
 */
export class SupplierPaymentsRpcHandlers {
  constructor(private readonly payments: SupplierPaymentsService) {}

  async handleCreate(raw: unknown): Promise<SupplierPaymentCreateResponse> {
    return this.payments.create(parseSupplierPaymentCreateMessage(raw));
  }

  async handleVoid(raw: unknown): Promise<SupplierPaymentVoidResponse> {
    return this.payments.void(parseSupplierPaymentVoidMessage(raw));
  }

  async handleGet(raw: unknown): Promise<SupplierPaymentGetResponse> {
    return this.payments.get(parseSupplierPaymentGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<SupplierPaymentsListResponse> {
    return this.payments.list(parseSupplierPaymentsListMessage(raw));
  }
}
