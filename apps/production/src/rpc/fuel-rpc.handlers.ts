import {
  parseFuelCreateMessage,
  parseFuelGetMessage,
  parseFuelLogsListMessage,
  parseFuelVoidMessage,
  type FuelCreateResponse,
  type FuelGetResponse,
  type FuelLogsListResponse,
  type FuelVoidResponse,
} from '@bkdash/contracts';
import type { FuelService } from '../fuel/fuel.service.js';

/**
 * Parses one queue payload and delegates to the fuel service (the run
 * handlers' convention). `production:write` covers create and void,
 * `production:read` get and list (M3.7).
 */
export class FuelRpcHandlers {
  constructor(private readonly fuel: FuelService) {}

  async handleCreate(raw: unknown): Promise<FuelCreateResponse> {
    return this.fuel.create(parseFuelCreateMessage(raw));
  }

  async handleVoid(raw: unknown): Promise<FuelVoidResponse> {
    return this.fuel.void(parseFuelVoidMessage(raw));
  }

  async handleGet(raw: unknown): Promise<FuelGetResponse> {
    return this.fuel.get(parseFuelGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<FuelLogsListResponse> {
    return this.fuel.list(parseFuelLogsListMessage(raw));
  }
}
