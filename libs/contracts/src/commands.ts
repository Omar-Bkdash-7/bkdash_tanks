import { z } from 'zod';

/**
 * The one ephemeral command of the catalog (docs/design/12-events.md, last
 * paragraph): `notification.otp.send` travels from `auth` to `notification`
 * straight to its queue — TTL equal to the code lifetime, no outbox, no DLQ.
 *
 * A command is deliberately NOT an event: it has no envelope, no version and
 * no `<producer>.<entity>.<action>.v<N>` name. Its payload is a plain JSON
 * document validated by the schema below; the transport contract lives in
 * `libs/messaging/src/ephemeral.ts`.
 */
export const OTP_SEND_COMMAND = 'notification.otp.send' as const;

/**
 * The plaintext code rides the broker by design — it has to reach the email
 * template. What must NEVER happen (11-notification.md): persisting it in
 * the `notifications` row, logging it, or putting it in the outbox. The
 * notification service redacts it from every log line and stores only
 * code-free template parameters.
 */
export const otpSendCommandSchema = z.object({
  /** Digits only — produced by the auth service's OTP policy. */
  code: z
    .string()
    .regex(/^\d+$/, 'must be digits only')
    .min(4)
    .max(10),
  /** Canonical recipient address (already trimmed/lowercased by auth). */
  toAddress: z.email().max(254),
  /** Template language; chosen by the user's locale at request time. */
  locale: z.enum(['ar', 'en']),
  /** Validity shown in the email and used as the message TTL (seconds). */
  ttlSeconds: z.int().min(1).max(3600).default(300),
  /** Correlation id of the request that asked for the code (UUID — the
   * `notifications.correlation_id` column is a UUID). */
  correlationId: z.uuid(),
  /**
   * Event id that caused this command, when one exists — feeds the
   * (sourceEventId, template, toAddress) dedup key. OTP commands may omit it.
   */
  sourceEventId: z.uuid().optional(),
});

export type OtpSendCommand = z.output<typeof otpSendCommandSchema>;

/**
 * Validates and narrows an unknown value into an {@link OtpSendCommand};
 * throws a `ZodError` when it is not one.
 */
export function parseOtpSendCommand(value: unknown): OtpSendCommand {
  return otpSendCommandSchema.parse(value);
}

/** Type guard counterpart of {@link parseOtpSendCommand}. */
export function isOtpSendCommand(value: unknown): value is OtpSendCommand {
  return otpSendCommandSchema.safeParse(value).success;
}
