import {
  parseAdjustmentCancelMessage,
  parseAdjustmentConfirmMessage,
  parseAdjustmentCreateMessage,
  parseAdjustmentGetMessage,
  parseAdjustmentListMessage,
  parseAdjustmentUpdateMessage,
  type AdjustmentCancelResponse,
  type AdjustmentConfirmResponse,
  type AdjustmentCreateResponse,
  type AdjustmentGetResponse,
  type AdjustmentListResponse,
  type AdjustmentUpdateResponse,
} from '@bkdash/contracts';
import type { AdjustmentsService } from '../stock/adjustments.service.js';

/**
 * Parses one queue payload and delegates to the adjustment document service
 * (the catalogue handlers' convention). Validation lives in the contracts —
 * including the per-type line rules, which `adjustmentCreateMessageSchema`
 * refines — the domain lives in the service; a malformed payload throws a
 * `ZodError` and the RpcServer answers `{ error }`.
 *
 * The handlers are `async` on purpose: parsing throws synchronously for an
 * invalid payload, and an async body turns that into a REJECTION — the shape
 * the RpcServer's try/catch expects.
 *
 * Authorization is NOT decided here: `inventory:adjust` is a JWT claim the
 * gateway checks (M2.11) before the message is sent, and the service records
 * the actor for the audit columns and the status history.
 */
export class AdjustmentsRpcHandlers {
  constructor(private readonly adjustments: AdjustmentsService) {}

  async handleCreate(raw: unknown): Promise<AdjustmentCreateResponse> {
    return this.adjustments.create(parseAdjustmentCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<AdjustmentUpdateResponse> {
    return this.adjustments.update(parseAdjustmentUpdateMessage(raw));
  }

  async handleConfirm(raw: unknown): Promise<AdjustmentConfirmResponse> {
    return this.adjustments.confirm(parseAdjustmentConfirmMessage(raw));
  }

  async handleCancel(raw: unknown): Promise<AdjustmentCancelResponse> {
    return this.adjustments.cancel(parseAdjustmentCancelMessage(raw));
  }

  async handleGet(raw: unknown): Promise<AdjustmentGetResponse> {
    return this.adjustments.get(parseAdjustmentGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<AdjustmentListResponse> {
    return this.adjustments.list(parseAdjustmentListMessage(raw));
  }
}
