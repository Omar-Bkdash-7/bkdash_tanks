import {
  parseWorkerCreateMessage,
  parseWorkerGetMessage,
  parseWorkerRateAddMessage,
  parseWorkerRatesListMessage,
  parseWorkerUpdateMessage,
  parseWorkersListMessage,
  type WorkerCreateResponse,
  type WorkerGetResponse,
  type WorkerRateAddResponse,
  type WorkerRatesListResponse,
  type WorkerUpdateResponse,
  type WorkersListResponse,
} from '@bkdash/contracts';
import type { WorkersService } from '../workers/workers.service.js';

/**
 * Parses one queue payload and delegates to the workers service (the
 * sales/procurement handlers' convention). `async` on purpose: a `ZodError`
 * from `parse` becomes a rejection, which is the shape the RpcServer's
 * try/catch expects.
 *
 * `hr:read`/`hr:write` are gateway claims (M5.4 for the routes); nothing about
 * authorization is decided here.
 */
export class WorkerRpcHandlers {
  constructor(private readonly workers: WorkersService) {}

  async handleCreate(raw: unknown): Promise<WorkerCreateResponse> {
    return this.workers.create(parseWorkerCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<WorkerUpdateResponse> {
    return this.workers.update(parseWorkerUpdateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<WorkerGetResponse> {
    return this.workers.get(parseWorkerGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<WorkersListResponse> {
    return this.workers.list(parseWorkersListMessage(raw));
  }

  async handleRateAdd(raw: unknown): Promise<WorkerRateAddResponse> {
    return this.workers.addRate(parseWorkerRateAddMessage(raw));
  }

  async handleRatesList(raw: unknown): Promise<WorkerRatesListResponse> {
    return this.workers.listRates(parseWorkerRatesListMessage(raw));
  }
}
