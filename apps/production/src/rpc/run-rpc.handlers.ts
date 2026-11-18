import {
  parseRunCancelMessage,
  parseRunCompleteMessage,
  parseRunCreateMessage,
  parseRunGetMessage,
  parseRunResendMessage,
  parseRunReverseMessage,
  parseRunStartMessage,
  parseRunUpdateMessage,
  parseRunsListMessage,
  type RunCancelResponse,
  type RunCompleteResponse,
  type RunCreateResponse,
  type RunGetResponse,
  type RunResendResponse,
  type RunReverseResponse,
  type RunStartResponse,
  type RunsListResponse,
  type RunUpdateResponse,
} from '@bkdash/contracts';
import type { RunService } from '../runs/run.service.js';

/**
 * Parses one queue payload and delegates to the run service (the recipe
 * handlers' convention). `async` on purpose: a `ZodError` from `parse` becomes
 * a rejection, which is the shape the RpcServer's try/catch expects.
 *
 * `production:write` is the gateway's claim for every transition (M3.7);
 * `production:read` covers get and list.
 */
export class RunRpcHandlers {
  constructor(private readonly runs: RunService) {}

  async handleCreate(raw: unknown): Promise<RunCreateResponse> {
    return this.runs.create(parseRunCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<RunUpdateResponse> {
    return this.runs.update(parseRunUpdateMessage(raw));
  }

  async handleStart(raw: unknown): Promise<RunStartResponse> {
    return this.runs.start(parseRunStartMessage(raw));
  }

  async handleComplete(raw: unknown): Promise<RunCompleteResponse> {
    return this.runs.complete(parseRunCompleteMessage(raw));
  }

  async handleCancel(raw: unknown): Promise<RunCancelResponse> {
    return this.runs.cancel(parseRunCancelMessage(raw));
  }

  async handleGet(raw: unknown): Promise<RunGetResponse> {
    return this.runs.get(parseRunGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<RunsListResponse> {
    return this.runs.list(parseRunsListMessage(raw));
  }

  async handleResend(raw: unknown): Promise<RunResendResponse> {
    return this.runs.resend(parseRunResendMessage(raw));
  }

  async handleReverse(raw: unknown): Promise<RunReverseResponse> {
    return this.runs.reverse(parseRunReverseMessage(raw));
  }
}
