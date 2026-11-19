import {
  parseCashSaleCreateMessage,
  parseSalesPaymentCreateMessage,
  parseSalesPaymentGetMessage,
  parseSalesPaymentVoidMessage,
  parseSalesPaymentsListMessage,
  type CashSaleCreateResponse,
  type SalesPaymentCreateResponse,
  type SalesPaymentGetResponse,
  type SalesPaymentsListResponse,
  type SalesPaymentVoidResponse,
} from '@bkdash/contracts';
import type { CashSaleService } from '../payments/cash-sale.service.js';
import type { CustomerPaymentsService } from '../payments/customer-payments.service.js';

/**
 * The five payment queues of M4.8. Parsing in the contracts, the money in the
 * services; `async` so a `ZodError` becomes a rejection for the RpcServer.
 */
export class PaymentRpcHandlers {
  constructor(
    private readonly payments: CustomerPaymentsService,
    private readonly cashSales: CashSaleService,
  ) {}

  async handleCreate(raw: unknown): Promise<SalesPaymentCreateResponse> {
    return this.payments.create(parseSalesPaymentCreateMessage(raw));
  }

  async handleVoid(raw: unknown): Promise<SalesPaymentVoidResponse> {
    return this.payments.void(parseSalesPaymentVoidMessage(raw));
  }

  async handleGet(raw: unknown): Promise<SalesPaymentGetResponse> {
    return this.payments.get(parseSalesPaymentGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<SalesPaymentsListResponse> {
    return this.payments.list(parseSalesPaymentsListMessage(raw));
  }

  async handleCashSale(raw: unknown): Promise<CashSaleCreateResponse> {
    return this.cashSales.create(parseCashSaleCreateMessage(raw));
  }
}
