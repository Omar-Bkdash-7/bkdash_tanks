import { BadGatewayException } from '@nestjs/common';
import type { ZodType } from 'zod';

/** One request/reply round trip: the contract schemas guard BOTH sides. */
export interface DomainRpcCall {
  queue: string;
  request: ZodType;
  payload: unknown;
  response: ZodType;
  /**
   * How long this call may take; the client's default when omitted. The
   * dashboard (M5.9.2) gives each service a short one so a slow part cannot
   * hold the screen.
   */
  timeoutMs?: number;
}

/**
 * A domain call that missed its deadline. It stays a 502, the client-facing
 * contract every route already had, but its own class lets the dashboard name
 * the missing part a timeout instead of a failure (M5.9.2).
 */
export class DomainRpcTimeoutException extends BadGatewayException {
  constructor(message = 'Domain request timed out') {
    super(message);
  }
}

/**
 * The gateway's door to the domain services (M2.11): inventory and
 * procurement answer over the same broker as auth, and every route is a thin
 * translation of HTTP onto one contract message. Controllers inject this
 * token and stay testable without a broker.
 */
export interface DomainRpcPort {
  call<T>(options: DomainRpcCall): Promise<T>;
  /**
   * `call` for a route whose documented HTTP body omits the reply's `ok`
   * discriminator (lists and statements) — see `DomainRpcClient`.
   */
  callWithoutOk<T extends { ok: boolean }>(
    options: DomainRpcCall,
  ): Promise<Omit<T, 'ok'>>;
}
