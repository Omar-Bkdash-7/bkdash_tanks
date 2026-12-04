import {
  parseFinanceExchangeRateSetMessage,
  parseFinanceExchangeRatesCurrentMessage,
  parseFinanceExchangeRatesHistoryMessage,
  parseFinanceTransferCreateMessage,
  parseFinanceTransferGetMessage,
  parseFinanceTransferVoidMessage,
  parseFinanceTransfersListMessage,
  type FinanceExchangeRateSetResponse,
  type FinanceExchangeRatesCurrentResponse,
  type FinanceExchangeRatesHistoryResponse,
  type FinanceTransferCreateResponse,
  type FinanceTransferGetResponse,
  type FinanceTransferVoidResponse,
  type FinanceTransfersListResponse,
} from '@bkdash/contracts';
import type { RatesService } from '../rates/rates.service.js';
import type { TransfersService } from '../transfers/transfers.service.js';

/**
 * Parses one queue payload and delegates to its service (the M5.5 convention):
 * `finance.exchange-rates.*` (M5.6) and `finance.transfers.*` (M5.6).
 */
export class RatesTransfersRpcHandlers {
  constructor(
    private readonly rates: RatesService,
    private readonly transfers: TransfersService,
  ) {}

  async handleRateSet(raw: unknown): Promise<FinanceExchangeRateSetResponse> {
    return this.rates.set(parseFinanceExchangeRateSetMessage(raw));
  }

  async handleRatesCurrent(
    raw: unknown,
  ): Promise<FinanceExchangeRatesCurrentResponse> {
    return this.rates.current(parseFinanceExchangeRatesCurrentMessage(raw));
  }

  /** P0.3: the rate log behind `GET /v1/exchange-rates`. */
  async handleRatesHistory(
    raw: unknown,
  ): Promise<FinanceExchangeRatesHistoryResponse> {
    return this.rates.history(parseFinanceExchangeRatesHistoryMessage(raw));
  }

  async handleTransferCreate(
    raw: unknown,
  ): Promise<FinanceTransferCreateResponse> {
    return this.transfers.create(parseFinanceTransferCreateMessage(raw));
  }

  async handleTransferVoid(
    raw: unknown,
  ): Promise<FinanceTransferVoidResponse> {
    return this.transfers.void(parseFinanceTransferVoidMessage(raw));
  }

  async handleTransferGet(raw: unknown): Promise<FinanceTransferGetResponse> {
    return this.transfers.get(parseFinanceTransferGetMessage(raw));
  }

  /** P0.6: the paged transfer list a finance screen reads. */
  async handleTransferList(raw: unknown): Promise<FinanceTransfersListResponse> {
    return this.transfers.list(parseFinanceTransfersListMessage(raw));
  }
}
