import { z } from 'zod';

/**
 * The auth login RPC messages (docs/tasks/m1.md M1.4): `auth.otp.request`
 * and `auth.otp.verify`. Like every RPC of the catalog they are
 * request/reply over RabbitMQ queues named after the message — but unlike
 * events they are NOT envelopes: plain validated payloads, the reply is
 * `{ result }` / `{ error }` by the RpcServer convention.
 *
 * Anti-enumeration is contractual (docs/design/04-auth.md OTP rule 3): the
 * `auth.otp.request` response is the constant `{ ok: true }` — whether or
 * not the account exists, whether the send happened or a resend cooldown
 * suppressed it. Everything else (issuing, delivery, audit) is a side
 * effect the auth service owns.
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const AUTH_OTP_REQUEST_RPC = 'auth.otp.request';
export const AUTH_OTP_VERIFY_RPC = 'auth.otp.verify';

/** Optional request context for the audit trail (never echoed back). */
const requestContext = {
  ip: z.string().max(45).optional(),
  userAgent: z.string().max(300).optional(),
};

/**
 * Every RPC schema is `.strict()`: unknown fields are a contract violation,
 * not data to ignore — and on RESPONSES the closedness is the
 * anti-enumeration guarantee itself (an extra `userId` on `auth.otp.request`
 * would be an enumeration leak).
 */
export const authOtpRequestMessageSchema = z
  .object({
    /** The address to send the login code to. */
    email: z.email().max(254),
    ...requestContext,
  })
  .strict();

export type AuthOtpRequestMessage = z.infer<typeof authOtpRequestMessageSchema>;

/**
 * The constant response of `auth.otp.request` — the shape is fixed by rule 3
 * so a missing account and a suppressed resend are indistinguishable.
 */
export const authOtpRequestResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();

export type AuthOtpRequestResponse = z.infer<typeof authOtpRequestResponseSchema>;

export const authOtpVerifyMessageSchema = z
  .object({
    email: z.email().max(254),
    /**
     * 4–10 digits: the store comparison and the attempt accounting are exact
     * to the configured `AUTH_OTP_CODE_LENGTH`; the message stays
     * length-agnostic so changing the policy needs no contract change.
     */
    code: z.string().regex(/^\d{4,10}$/, 'must be 4-10 digits'),
    ...requestContext,
  })
  .strict();

export type AuthOtpVerifyMessage = z.infer<typeof authOtpVerifyMessageSchema>;

/** Success: a bearer access token the gateway verifies locally, plus the
 * refresh token that opens the session's rotation family (M1.5). */
export const authOtpVerifySuccessSchema = z
  .object({
    ok: z.literal(true),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    tokenType: z.literal('Bearer'),
    /** Seconds the ACCESS token lives (10-15 minutes per design rule 4). */
    expiresInSeconds: z.number().int().min(1),
  })
  .strict();

/** Failure with a machine-readable reason; `attemptsLeft` only on `invalid`. */
export const authOtpVerifyFailureSchema = z
  .object({
    ok: z.literal(false),
    reason: z.enum(['invalid', 'locked', 'not_found']),
    attemptsLeft: z.number().int().min(0).optional(),
  })
  .strict();

export const authOtpVerifyResponseSchema = z.union([
  authOtpVerifySuccessSchema,
  authOtpVerifyFailureSchema,
]);

export type AuthOtpVerifySuccess = z.infer<typeof authOtpVerifySuccessSchema>;
export type AuthOtpVerifyFailure = z.infer<typeof authOtpVerifyFailureSchema>;
export type AuthOtpVerifyResponse = z.infer<typeof authOtpVerifyResponseSchema>;

/** Parses one side of an RPC exchange, rethrowing with a named message. */
export function parseOtpRequestMessage(value: unknown): AuthOtpRequestMessage {
  return authOtpRequestMessageSchema.parse(value);
}

export function parseOtpVerifyMessage(value: unknown): AuthOtpVerifyMessage {
  return authOtpVerifyMessageSchema.parse(value);
}

/*
 * ─── M1.5: registration, refresh and logout ────────────────────────────────
 */

/** Queue names — the message name IS the queue name (RPC convention). */
export const AUTH_REGISTER_RPC = 'auth.register';
export const AUTH_REFRESH_RPC = 'auth.refresh';
export const AUTH_LOGOUT_RPC = 'auth.logout';

/** ITU-T E.164: "+" then 1–15 digits, first digit 1–9. */
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

export const authRegisterMessageSchema = z
  .object({
    email: z.email().max(254),
    phone: z.string().regex(E164_PATTERN, 'must be E.164 (e.g. +9647701234567)'),
    fullName: z.string().trim().min(1).max(120),
    /** Language of messages; the users row defaults to `ar`. */
    locale: z.enum(['ar', 'en']).optional(),
    ...requestContext,
  })
  .strict();

export type AuthRegisterMessage = z.infer<typeof authRegisterMessageSchema>;

/**
 * Success carries the created user's id (a CUSTOMER in PENDING, activated by
 * the first successful OTP — rule 6). A duplicate email or phone is a typed
 * failure, not a transport error: the caller can render a field-level
 * message (the M1.5 verify item demands a CLEAR error).
 */
export const authRegisterResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), userId: z.uuid() })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['duplicate_email', 'duplicate_phone']),
    })
    .strict(),
]);

export type AuthRegisterResponse = z.infer<typeof authRegisterResponseSchema>;

/**
 * The presented refresh token rides the message in full (the server stores
 * only its SHA-256); size-capped to keep a hostile queue payload bounded.
 */
const refreshTokenField = z.string().min(20).max(2_000);

export const authRefreshMessageSchema = z
  .object({
    refreshToken: refreshTokenField,
    ...requestContext,
  })
  .strict();

export type AuthRefreshMessage = z.infer<typeof authRefreshMessageSchema>;

/**
 * Success rotates the family: a NEW refresh token rides back with the fresh
 * access token. `revoked` means the presented token was already rotated or
 * revoked — possible theft, the whole family has been revoked (rule 5).
 */
export const authRefreshResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      accessToken: z.string().min(1),
      refreshToken: z.string().min(1),
      tokenType: z.literal('Bearer'),
      expiresInSeconds: z.number().int().min(1),
    })
    .strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['invalid', 'revoked']) })
    .strict(),
]);

export type AuthRefreshResponse = z.infer<typeof authRefreshResponseSchema>;

export const authLogoutMessageSchema = z
  .object({
    refreshToken: refreshTokenField,
    ...requestContext,
  })
  .strict();

export type AuthLogoutMessage = z.infer<typeof authLogoutMessageSchema>;

/**
 * The constant logout response (the OTP rule 3 discipline applied to
 * logouts): whether the token was valid, already rotated or unknown, the
 * answer is `{ ok: true }` — logout is idempotent and must not leak session
 * state. The `auth.session.revoked` event is the real result.
 */
export const authLogoutResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();

export type AuthLogoutResponse = z.infer<typeof authLogoutResponseSchema>;

export function parseRegisterMessage(value: unknown): AuthRegisterMessage {
  return authRegisterMessageSchema.parse(value);
}

export function parseRefreshMessage(value: unknown): AuthRefreshMessage {
  return authRefreshMessageSchema.parse(value);
}

export function parseLogoutMessage(value: unknown): AuthLogoutMessage {
  return authLogoutMessageSchema.parse(value);
}
