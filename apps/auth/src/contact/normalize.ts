import {
  parsePhoneNumberFromString,
  type CountryCode,
} from 'libphonenumber-js';

/**
 * Canonicalization-grade contact normalization (docs/tasks/m1.md M1.2 and
 * docs/design/04-auth.md rule 7): emails are trimmed and lowercased, phones
 * are normalized to E.164 with libphonenumber-js. The canonical strings feed
 * identity hashing (Redis OTP keys) and the unique columns on `users`.
 *
 * Deliberate scope: this module rewrites a *plausible* contact into its
 * canonical form and rejects values that can never be one. Exhaustive RFC
 * validation is the API schema layer's job (M1.4/M1.5 RPCs), which is why the
 * patterns below intentionally mirror what `z.email()` accepts.
 */

/**
 * The HTML5 email pattern zod reuses for `z.email()`: requires one `@`, a
 * non-empty local part and a dotted domain. Keeps the canonicalizer aligned
 * with the API-layer validator instead of reinventing RFC 5322.
 */
const EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * Canonicalizes an email address: trims surrounding whitespace and
 * lowercases every character (the de-facto rule for user-addressed mail and
 * the rule the M1.1 seed already applied to `users.email`).
 *
 * Throws a `TypeError` for empty values and anything that is not even
 * shape-wise an address — failing loud beats deriving a wrong hash key.
 * Error messages never echo the input value so the exception can surface in
 * logs without leaking PII.
 */
export function normalizeEmail(text: string): string {
  const normalized = text.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new TypeError('email must not be empty');
  }
  if (!EMAIL_PATTERN.test(normalized)) {
    throw new TypeError('email is not a valid address');
  }
  return normalized;
}

export interface NormalizePhoneOptions {
  /**
   * ISO 3166-1 alpha-2 country hint, required only when the input is written
   * without a leading `+`. Without the hint, only explicit international
   * numbers are accepted (v1 never invents a country implicitly).
   */
  defaultCountry?: CountryCode;
}

/**
 * Canonicalizes a phone number to E.164 (`+9647701234567`), trimming
 * surrounding whitespace and internal formatting (`+49 (0) 152 …`).
 *
 * `+`-prefixed input is parsed without any country hint; national writing
 * (`0770 123 4567`) is accepted only with an explicit `defaultCountry`.
 * Throws a `TypeError` when the value is empty, lacks a leading `+` while no
 * default country was given, or is simply not a valid number — again without
 * echoing the input, since the canonical phone is a live PII value.
 */
export function normalizePhone(
  text: string,
  options: NormalizePhoneOptions = {},
): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new TypeError('phone must not be empty');
  }
  if (!trimmed.startsWith('+') && options.defaultCountry === undefined) {
    throw new TypeError(
      'phone must start with + (national writing needs a default country)',
    );
  }
  const parsed =
    options.defaultCountry === undefined
      ? parsePhoneNumberFromString(trimmed)
      : parsePhoneNumberFromString(trimmed, options.defaultCountry);
  if (parsed === undefined || !parsed.isValid()) {
    throw new TypeError('phone is not a valid E.164 number');
  }
  return parsed.number;
}
