import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Header used to propagate a correlation id between services.
 */
export const CORRELATION_ID_HEADER = 'x-correlation-id';

/**
 * Correlation context carried by AsyncLocalStorage across the whole
 * request/effect chain.
 */
export interface CorrelationStore {
  correlationId: string;
}

const storage = new AsyncLocalStorage<CorrelationStore>();

export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return storage.run({ correlationId }, fn);
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}

export function newCorrelationId(): string {
  return randomUUID();
}

/**
 * Companion values are sanitized before they are trusted (a hostile or
 * mirrored header must not be able to inject arbitrary text into logs).
 */
export function isAcceptableCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
}
