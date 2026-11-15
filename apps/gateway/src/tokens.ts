/**
 * DI tokens of the gateway's M1.8 runtime that carry values Nest cannot
 * resolve alone (wired by AppModule.forRoot). They live here — NOT in
 * app.module.ts — because the guards and the runner import them too, and a
 * provider importing its own module would be a circular import.
 */

/** The revocation store the JWT guard asks on every authenticated request. */
export const SESSION_REVOCATIONS = Symbol('bkdash.gateway.revocations');

/** The throttler storage, registered so its shutdown hook runs. */
export const THROTTLER_STORAGE_INSTANCE = Symbol(
  'bkdash.gateway.throttler-storage',
);

/** The RabbitMQ URL consumed for `auth.session.revoked` (optional). */
export const GATEWAY_RABBIT_URL = Symbol('bkdash.gateway.rabbit.url');

/** The access-token lifetime of the revocation keys (seconds). */
export const GATEWAY_ACCESS_TOKEN_TTL = Symbol(
  'bkdash.gateway.access-token-ttl',
);

