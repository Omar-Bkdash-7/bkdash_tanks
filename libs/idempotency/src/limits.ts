/**
 * Column limits of the `idempotency_keys` table
 * (docs/design/03-common-tables.md): `scope` VARCHAR(150) ("userId + route
 * path"), `key` VARCHAR(100) (the Idempotency-Key header value),
 * `request_hash` CHAR(64) (SHA-256 hex).
 */
export const IDEMPOTENCY_SCOPE_MAX = 150;
export const IDEMPOTENCY_KEY_MAX = 100;
