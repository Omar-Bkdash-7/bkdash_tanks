import type { IdempotencyStoreClient } from './client.js';
import type { IdempotencyStatusValue } from './status.js';

/**
 * The idempotency row-store over `idempotency_keys`
 * (docs/design/03-common-tables.md, six shared tables — created by the M0.6
 * migration this repository already deploys). Raw SQL over the structural
 * client (ADR-002 §7 / ADR-004 §1 precedent): libraries cannot import a
 * generated client, and every query returns snake_case columns that are
 * mapped explicitly.
 *
 * The ONE insert-first statement the interceptor relies on does everything
 * the design needs in a single round-trip:
 *
 * > It inserts the IN_PROGRESS row first and maps a unique violation to the
 * > existing record. Expired keys (`expiresAt`) count as absent.
 *
 * `INSERT … ON CONFLICT ("scope","key") DO UPDATE … WHERE expires_at <=
 * now()` yields `rowCount = 1` for a fresh insert AND for an atomic
 * take-over of an expired row, and `0` when a live row already holds the
 * key — the caller then maps it to the 409 / replay / 422 rules. Postgres
 * serializes competing take-overs on the row lock: exactly one of two
 * concurrent (expired) claims becomes the owner.
 */
export interface IdempotencyClaim {
  scope: string;
  key: string;
  requestHash: string;
  /** Absolute expiry of the claim (now + TTL; the interceptor computes it). */
  expiresAt: Date;
}

/** The live (non-expired) stored state of a claimed key. */
export interface IdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  status: IdempotencyStatusValue;
  responseCode: number | null;
  responseBody: unknown;
  createdAt: Date;
  expiresAt: Date;
}

export interface IdempotencyCompletion {
  scope: string;
  key: string;
  requestHash: string;
  /** The real status code the response carried. */
  responseCode: number;
  /** JSON-serializable body the response carried (null when empty). */
  responseBody: unknown;
}

const INSERT_FIRST = `INSERT INTO idempotency_keys ("scope", "key", "request_hash", "expires_at")
  VALUES ($1, $2, $3, $4::timestamptz)
  ON CONFLICT ("scope", "key") DO UPDATE SET
    request_hash = EXCLUDED.request_hash,
    status = 'IN_PROGRESS',
    response_code = NULL,
    response_body = NULL,
    created_at = now(),
    expires_at = EXCLUDED.expires_at
  WHERE idempotency_keys.expires_at <= now()`;

export const SELECT_LIVE = `SELECT scope, "key", request_hash, "status", response_code, response_body, created_at, expires_at
  FROM idempotency_keys
  WHERE "scope" = $1 AND "key" = $2 AND expires_at > now()`;

export const UPDATE_COMPLETE = `UPDATE idempotency_keys
  SET status = 'COMPLETED', response_code = $3, response_body = $4::jsonb
  WHERE "scope" = $1 AND "key" = $2 AND request_hash = $5 AND status = 'IN_PROGRESS' AND expires_at > now()`;

export const DELETE_IN_PROGRESS = `DELETE FROM idempotency_keys
  WHERE "scope" = $1 AND "key" = $2 AND status = 'IN_PROGRESS'`;

export const DELETE_EXPIRED = `DELETE FROM idempotency_keys WHERE expires_at <= now()`;

/**
 * Types a raw row of the SELECT above (columns aliased snake_case, mapped
 * explicitly — the raw queries return snake_case, 02-conventions.md).
 */
function toRecord(row: Record<string, unknown>): IdempotencyRecord {
  return {
    scope: String(row.scope),
    key: String(row.key),
    requestHash: String(row.request_hash),
    status: row.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
    responseCode: row.response_code === null ? null : Number(row.response_code),
    responseBody: row.response_body ?? null,
    createdAt: new Date(String(row.created_at)),
    expiresAt: new Date(String(row.expires_at)),
  };
}

/**
 * Insert-first claim. `true` = this caller owns the key (fresh insert, or an
 * atomic take-over of a row whose expiry has passed — "expired keys count as
 * absent"); `false` = a live (IN_PROGRESS or COMPLETED) row exists and must
 * be mapped through the 409 / replay / 422 rules by the caller.
 */
export async function claim(
  store: IdempotencyStoreClient,
  input: IdempotencyClaim,
): Promise<boolean> {
  const rows = await store.$executeRawUnsafe(
    INSERT_FIRST,
    input.scope,
    input.key,
    input.requestHash,
    input.expiresAt.toISOString(),
  );
  return rows === 1;
}

/** The live record for a claimed key, or null when absent/expired. */
export async function readLive(
  store: IdempotencyStoreClient,
  scope: string,
  key: string,
): Promise<IdempotencyRecord | null> {
  const rows = await store.$queryRawUnsafe(SELECT_LIVE, scope, key);
  return rows.length > 0 ? toRecord(rows[0]) : null;
}

/**
 * Stores the real response of an owned IN_PROGRESS row. The WHERE is
 * defensive (IN_PROGRESS + live + same hash): an earlier owner that came
 * back past its own expiry cannot overwrite a newer claimant's progress.
 */
export async function complete(
  store: IdempotencyStoreClient,
  input: IdempotencyCompletion,
): Promise<void> {
  await store.$executeRawUnsafe(
    UPDATE_COMPLETE,
    input.scope,
    input.key,
    input.responseCode,
    JSON.stringify(input.responseBody ?? null),
    input.requestHash,
  );
}

/**
 * Removes an owned IN_PROGRESS row so a client may retry with the same key
 * ("a non-2xx result deletes the key so the client can retry"). The status
 * filter keeps completed responses irreversible.
 */
export function discard(
  store: IdempotencyStoreClient,
  scope: string,
  key: string,
): PromiseLike<number> {
  return store.$executeRawUnsafe(DELETE_IN_PROGRESS, scope, key);
}

/**
 * The retention sweep behind "a CronJob removes expired rows"
 * (16-libs.md): returns the number of removed rows. Deployment (K8s CronJob)
 * is an ops milestone; every service can call this from its scheduler.
 */
export function purgeExpired(store: IdempotencyStoreClient): PromiseLike<number> {
  return store.$executeRawUnsafe(DELETE_EXPIRED);
}
