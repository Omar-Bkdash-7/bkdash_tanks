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

/** Success: a bearer access token the gateway verifies locally. */
export const authOtpVerifySuccessSchema = z
  .object({
    ok: z.literal(true),
    accessToken: z.string().min(1),
    tokenType: z.literal('Bearer'),
    /** Seconds the token lives (10-15 minutes per design rule 4). */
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
