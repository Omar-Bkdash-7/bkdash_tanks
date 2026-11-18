import {
  parsePriceListCreateMessage,
  parsePriceListGetMessage,
  parsePriceListItemRemoveMessage,
  parsePriceListItemUpsertMessage,
  parsePriceListsListMessage,
  parsePriceListUpdateMessage,
  type PriceListCreateResponse,
  type PriceListGetResponse,
  type PriceListItemRemoveResponse,
  type PriceListItemUpsertResponse,
  type PriceListsListResponse,
  type PriceListUpdateResponse,
} from '@bkdash/contracts';
import type { PriceListService } from '../pricing/price-lists.service.js';

/**
 * Parses one queue payload and delegates to the price-list service. `async` on
 * purpose: a `ZodError` from `parse` becomes a rejection, which is the shape
 * the RpcServer's try/catch expects.
 */
export class PriceListRpcHandlers {
  constructor(private readonly priceLists: PriceListService) {}

  async handleCreate(raw: unknown): Promise<PriceListCreateResponse> {
    return this.priceLists.create(parsePriceListCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<PriceListUpdateResponse> {
    return this.priceLists.update(parsePriceListUpdateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<PriceListGetResponse> {
    return this.priceLists.get(parsePriceListGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<PriceListsListResponse> {
    return this.priceLists.list(parsePriceListsListMessage(raw));
  }

  async handleUpsertItem(raw: unknown): Promise<PriceListItemUpsertResponse> {
    return this.priceLists.upsertItems(parsePriceListItemUpsertMessage(raw));
  }

  async handleRemoveItem(raw: unknown): Promise<PriceListItemRemoveResponse> {
    return this.priceLists.removeItem(parsePriceListItemRemoveMessage(raw));
  }
}
