import {
  parseSalesReturnCreateMessage,
  parseSalesReturnGetMessage,
  parseSalesReturnRetryMessage,
  parseSalesReturnsListMessage,
  parseSalesReturnsMonitorMessage,
  type SalesReturnCreateResponse,
  type SalesReturnGetResponse,
  type SalesReturnRetryResponse,
  type SalesReturnsListResponse,
  type SalesReturnsMonitorResponse,
} from '@bkdash/contracts';
import type { ReturnService } from '../returns/return.service.js';

/**
 * The `sales.returns.*` queue (M4.9). Permissions stay the gateway's
 * (`sales:read` for the reads, `sales:write` for the create); the service
 * records the actor on the document.
 */
export class ReturnRpcHandlers {
  constructor(private readonly returns: ReturnService) {}

  async handleCreate(raw: unknown): Promise<SalesReturnCreateResponse> {
    return this.returns.create(parseSalesReturnCreateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<SalesReturnGetResponse> {
    return this.returns.get(parseSalesReturnGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<SalesReturnsListResponse> {
    return this.returns.list(parseSalesReturnsListMessage(raw));
  }

  /** M4.9.1: the retry screen republishes a return whose restock FAILED. */
  async handleRetry(raw: unknown): Promise<SalesReturnRetryResponse> {
    return this.returns.retry(parseSalesReturnRetryMessage(raw));
  }

  /** M4.9.3: the stuck-return monitor, called by a CronJob. */
  async handleMonitor(raw: unknown): Promise<SalesReturnsMonitorResponse> {
    return this.returns.monitor(parseSalesReturnsMonitorMessage(raw));
  }
}
