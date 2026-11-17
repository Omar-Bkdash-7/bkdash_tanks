import {
  parseBomActivateMessage,
  parseBomCreateMessage,
  parseBomGetMessage,
  parseBomUpdateMessage,
  parseBomsListMessage,
  type BomActivateResponse,
  type BomCreateResponse,
  type BomGetResponse,
  type BomUpdateResponse,
  type BomsListResponse,
} from '@bkdash/contracts';
import type { BomService } from '../boms/bom.service.js';

/**
 * Parses one queue payload and delegates to the recipe service (the equipment
 * handlers' convention). `async` on purpose: a `ZodError` from `parse` becomes
 * a rejection, which is the shape the RpcServer's try/catch expects.
 *
 * `production:read`/`production:write` are gateway claims (M3.7); nothing is
 * decided here.
 */
export class BomRpcHandlers {
  constructor(private readonly boms: BomService) {}

  async handleCreate(raw: unknown): Promise<BomCreateResponse> {
    return this.boms.create(parseBomCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<BomUpdateResponse> {
    return this.boms.update(parseBomUpdateMessage(raw));
  }

  async handleActivate(raw: unknown): Promise<BomActivateResponse> {
    return this.boms.activate(parseBomActivateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<BomGetResponse> {
    return this.boms.get(parseBomGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<BomsListResponse> {
    return this.boms.list(parseBomsListMessage(raw));
  }
}
