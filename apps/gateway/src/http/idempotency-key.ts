import { BadRequestException } from '@nestjs/common';

/**
 * The `Idempotency-Key` header rules, in ONE place (16-libs.md "HTTP
 * idempotency"; `idempotency_keys."key"` is `VARCHAR(100)`).
 *
 * A malformed or missing key is the CLIENT's error, so it is a `400
 * header_validation` in the shared envelope — never a 500 from the store, and
 * never a silent no-op that turns a retried submit into a second document.
 *
 * - {@link requiredKey} is for a state transition: replaying it without a key
 *   is exactly the double-write the table exists to prevent.
 * - {@link optionalKey} is for an operation that already existed without the
 *   header: requiring it now would be a breaking change to `/v1`, so a client
 *   that omits it keeps working, and one that sends it gets the replay
 *   guarantee. The app should always send one.
 */

const MIN_LENGTH = 8;
const MAX_LENGTH = 100;

export function optionalKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const key = value.trim();
  if (key.length < MIN_LENGTH || key.length > MAX_LENGTH) {
    throw new BadRequestException({
      code: 'header_validation',
      message: `an Idempotency-Key header must be ${String(MIN_LENGTH)} to ${String(MAX_LENGTH)} characters`,
    });
  }
  return key;
}

export function requiredKey(value: string | undefined): string {
  const key = optionalKey(value);
  if (key === undefined) {
    throw new BadRequestException({
      code: 'header_validation',
      message: 'an Idempotency-Key header is required',
    });
  }
  return key;
}
