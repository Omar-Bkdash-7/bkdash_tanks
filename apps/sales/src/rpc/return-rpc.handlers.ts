import {
  parseSalesReturnCreateMessage,
  type SalesReturnCreateResponse,
} from '@bkdash/contracts';
import type { ReturnService } from '../returns/return.service.js';

/**
 * The `sales.returns.*` queue (M4.9). Permissions stay the gateway's
 * (`sales:write`); the service records the actor on the document.
 */
export class ReturnRpcHandlers {
  constructor(private readonly returns: ReturnService) {}

  async handleCreate(raw: unknown): Promise<SalesReturnCreateResponse> {
    return this.returns.create(parseSalesReturnCreateMessage(raw));
  }
}
