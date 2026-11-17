import {
  parseSupplierCreateMessage,
  parseSupplierDeactivateMessage,
  parseSupplierGetMessage,
  parseSupplierUpdateMessage,
  parseSuppliersListMessage,
  type SupplierCreateResponse,
  type SupplierDeactivateResponse,
  type SupplierGetResponse,
  type SupplierUpdateResponse,
  type SuppliersListResponse,
} from '@bkdash/contracts';
import type { SuppliersService } from '../suppliers/suppliers.service.js';

/**
 * Parses one queue payload and delegates to the supplier service (the
 * inventory catalogue handlers' convention). `async` on purpose: a `ZodError`
 * from `parse` becomes a rejection, which is the shape the RpcServer's
 * try/catch expects.
 *
 * `procurement:read`/`procurement:write` are gateway claims (M2.11); nothing
 * is decided here.
 */
export class SuppliersRpcHandlers {
  constructor(private readonly suppliers: SuppliersService) {}

  async handleCreate(raw: unknown): Promise<SupplierCreateResponse> {
    return this.suppliers.create(parseSupplierCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<SupplierUpdateResponse> {
    return this.suppliers.update(parseSupplierUpdateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<SupplierGetResponse> {
    return this.suppliers.get(parseSupplierGetMessage(raw));
  }

  async handleDeactivate(raw: unknown): Promise<SupplierDeactivateResponse> {
    return this.suppliers.deactivate(parseSupplierDeactivateMessage(raw));
  }

  async handleList(raw: unknown): Promise<SuppliersListResponse> {
    return this.suppliers.list(parseSuppliersListMessage(raw));
  }
}
