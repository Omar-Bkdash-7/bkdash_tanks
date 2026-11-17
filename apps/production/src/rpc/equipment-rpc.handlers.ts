import {
  parseEquipmentCreateMessage,
  parseEquipmentGetMessage,
  parseEquipmentListMessage,
  parseEquipmentUpdateMessage,
  type EquipmentCreateResponse,
  type EquipmentGetResponse,
  type EquipmentListResponse,
  type EquipmentUpdateResponse,
} from '@bkdash/contracts';
import type { EquipmentService } from '../equipment/equipment.service.js';

/**
 * Parses one queue payload and delegates to the equipment service (the
 * suppliers handlers' convention). `async` on purpose: a `ZodError` from
 * `parse` becomes a rejection, which is the shape the RpcServer's try/catch
 * expects.
 *
 * `production:read`/`production:write` are gateway claims (M3.7); nothing is
 * decided here.
 */
export class EquipmentRpcHandlers {
  constructor(private readonly equipment: EquipmentService) {}

  async handleCreate(raw: unknown): Promise<EquipmentCreateResponse> {
    return this.equipment.create(parseEquipmentCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<EquipmentUpdateResponse> {
    return this.equipment.update(parseEquipmentUpdateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<EquipmentGetResponse> {
    return this.equipment.get(parseEquipmentGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<EquipmentListResponse> {
    return this.equipment.list(parseEquipmentListMessage(raw));
  }
}
