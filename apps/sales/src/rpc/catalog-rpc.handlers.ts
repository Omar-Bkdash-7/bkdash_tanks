import {
  parseCatalogItemsMessage,
  type CatalogItemsResponse,
} from '@bkdash/contracts';
import type { CatalogService } from '../pricing/catalog.service.js';

/**
 * One queue, one method: the customer's catalog (M4.11). The gateway resolved
 * the customer from the token before asking, so no permission is decided here
 * and no parameter can widen the scope — `customerId` is the whole question.
 */
export class CatalogRpcHandlers {
  constructor(private readonly catalog: CatalogService) {}

  async handleItems(raw: unknown): Promise<CatalogItemsResponse> {
    return this.catalog.items(parseCatalogItemsMessage(raw));
  }
}
