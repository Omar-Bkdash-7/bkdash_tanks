import {
  parseWageAdjustmentCreateMessage,
  parseWageAdjustmentsListMessage,
  parseWageAdjustmentVoidMessage,
  type WageAdjustmentCreateResponse,
  type WageAdjustmentsListResponse,
  type WageAdjustmentVoidResponse,
} from '@bkdash/contracts';
import type { AdjustmentsService } from '../adjustments/adjustments.service.js';

/**
 * Parses one queue payload and delegates to the adjustments service (the
 * workers handlers' convention). `async` on purpose: a `ZodError` from `parse`
 * becomes a rejection, which is the shape the RpcServer's try/catch expects.
 */
export class AdjustmentRpcHandlers {
  constructor(private readonly adjustments: AdjustmentsService) {}

  async handleCreate(raw: unknown): Promise<WageAdjustmentCreateResponse> {
    return this.adjustments.create(parseWageAdjustmentCreateMessage(raw));
  }

  async handleVoid(raw: unknown): Promise<WageAdjustmentVoidResponse> {
    return this.adjustments.void(parseWageAdjustmentVoidMessage(raw));
  }

  async handleList(raw: unknown): Promise<WageAdjustmentsListResponse> {
    return this.adjustments.list(parseWageAdjustmentsListMessage(raw));
  }
}
