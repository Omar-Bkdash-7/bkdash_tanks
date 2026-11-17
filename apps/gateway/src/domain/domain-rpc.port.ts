import type { ZodType } from 'zod';

/** One request/reply round trip: the contract schemas guard BOTH sides. */
export interface DomainRpcCall {
  queue: string;
  request: ZodType;
  payload: unknown;
  response: ZodType;
}

/**
 * The gateway's door to the domain services (M2.11): inventory and
 * procurement answer over the same broker as auth, and every route is a thin
 * translation of HTTP onto one contract message. Controllers inject this
 * token and stay testable without a broker.
 */
export interface DomainRpcPort {
  call<T>(options: DomainRpcCall): Promise<T>;
}
