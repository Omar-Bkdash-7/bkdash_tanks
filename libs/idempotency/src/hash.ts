import { createHash } from 'node:crypto';
import {
  IDEMPOTENCY_KEY_MAX,
  IDEMPOTENCY_SCOPE_MAX,
} from './limits.js';

/**
 * The canonical hash and scope rules of docs/design/16-libs.md ("HTTP
 * idempotency"):
 *
 * > the request hash is SHA-256 of canonical JSON (method, path, body with
 * > stable key order).
 *
 * "Stable key order" means object keys are sorted RECURSIVELY (arrays keep
 * their order; object key order never matters). Two textual requests that
 * parse to the same JSON value therefore share one hash — `{a: 1}` and
 * `{a: 1.0}` are the same request; key-order differences never 422.
 * `method` is upper-cased so header case cannot diverge the hash.
 */

/** `idempotency_keys.key` is VARCHAR(100) (03-common-tables.md). */
export { IDEMPOTENCY_KEY_MAX, IDEMPOTENCY_SCOPE_MAX };

const upper = (v: unknown): string => String(v).toUpperCase();

/** Recursive key-sorted JSON string (the canonical serialization). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  // Non-plain objects (Date, Map, …) fall back to JSON semantics; bodies
  // produced by the body parser are plain objects by construction.
  return JSON.stringify(value) ?? 'null';
}

/** SHA-256 (hex, 64 chars) of canonical JSON of method + path + body. */
export function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(
      canonicalJson({ method: upper(method), path, body }),
    )
    .digest('hex');
}

/**
 * The dedupe scope: `userId + route path` (03-common-tables.md, the
 * VARCHAR(150) `scope`). The path above the subject never contains a
 * separator colon from the route side, and the (`subject`, `route`) pair is
 * truncated only if the raw join would exceed the column — the request hash
 * still disambiguates (a same-scope different-request tuple is 422, never a
 * wrong replay).
 */
export function idempotencyScope(subject: string, routePath: string): string {
  const scope = `${subject}:${routePath}`;
  return scope.length > IDEMPOTENCY_SCOPE_MAX
    ? scope.slice(0, IDEMPOTENCY_SCOPE_MAX)
    : scope;
}
