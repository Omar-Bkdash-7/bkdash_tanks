// @bkdash/idempotency — the HTTP idempotency interceptor over the shared
// `idempotency_keys` table (docs/design/16-libs.md "HTTP idempotency",
// M0.9.2).

export type { IdempotencyStoreClient } from './client.js';
export {
  IDEMPOTENCY_KEY_MAX,
  IDEMPOTENCY_SCOPE_MAX,
} from './limits.js';
export {
  canonicalJson,
  idempotencyScope,
  requestHash,
} from './hash.js';
export type {
  IdempotencyClaim,
  IdempotencyCompletion,
  IdempotencyRecord,
} from './store.js';
export {
  claim,
  complete,
  discard,
  purgeExpired,
  readLive,
} from './store.js';
export { DEFAULT_TTL_HOURS } from './interceptor.js';
export type {
  IdempotencyHttpRequest,
  IdempotencyHttpResponse,
  IdempotencyOptions,
} from './interceptor.js';
export { IdempotencyInterceptor } from './interceptor.js';
export type { IdempotencyStatusValue } from './status.js';
