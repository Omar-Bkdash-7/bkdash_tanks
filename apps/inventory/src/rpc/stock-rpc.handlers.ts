import {
  parseAvailabilityCheckMessage,
  parseBalancesListMessage,
  parseLedgerListMessage,
  type AvailabilityCheckResponse,
  type BalancesListResponse,
  type LedgerListResponse,
} from '@bkdash/contracts';
import type { StockReadsService } from '../stock/stock-reads.service.js';

/**
 * The read queues of M2.5: balances, the ledger and the advisory availability
 * check. Parsing lives in the contracts, the queries in the service; a
 * malformed payload throws a `ZodError` and the RpcServer answers `{ error }`.
 *
 * `async` on purpose: a synchronous throw from `parse` would escape the
 * RpcServer's try/catch, an async body turns it into a rejection.
 *
 * No permission is decided here — the gateway guards the routes (M2.11) and
 * forwards the permission claims; the service uses `costs:read` only to shape
 * the response (docs/design/04-auth.md).
 */
export class StockRpcHandlers {
  constructor(private readonly reads: StockReadsService) {}

  async handleBalancesList(raw: unknown): Promise<BalancesListResponse> {
    return this.reads.listBalances(parseBalancesListMessage(raw));
  }

  async handleLedgerList(raw: unknown): Promise<LedgerListResponse> {
    return this.reads.listLedger(parseLedgerListMessage(raw));
  }

  async handleAvailabilityCheck(raw: unknown): Promise<AvailabilityCheckResponse> {
    return this.reads.checkAvailability(parseAvailabilityCheckMessage(raw));
  }
}
