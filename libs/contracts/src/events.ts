import { z } from 'zod';

/**
 * The auth events of the catalog (docs/design/12-events.md), typed here so
 * every producer and consumer shares one vocabulary. Event envelopes and
 * naming live in `envelope.ts`; this file pins the DATA payloads of the
 * named events.
 */

/** Customer self-registration (M1.5) — consumers: sales, notification. */
export const AUTH_USER_REGISTERED_EVENT = 'auth.user.registered.v1';

export const authUserRegisteredDataSchema = z
  .object({
    userId: z.uuid(),
    /** Canonical (lowercase, trimmed) — mirrors the users row. */
    email: z.string().max(254),
    /** E.164 — mirrors the users row, same rule as the register message. */
    phone: z.string().regex(/^\+[1-9]\d{1,14}$/, 'must be E.164'),
    fullName: z.string().min(1).max(120),
  })
  .strict();

export type AuthUserRegisteredData = z.infer<typeof authUserRegisteredDataSchema>;

/** Immediate session revocation (M1.5 logout / M1.6 suspension). */
export const AUTH_SESSION_REVOKED_EVENT = 'auth.session.revoked.v1';

/**
 * `sid` revokes ONE session; `userId` revokes EVERY session of the user.
 * Exactly one of the two is present — the schema is a closed union.
 */
export const authSessionRevokedDataSchema = z.union([
  z.object({ sid: z.uuid() }).strict(),
  z.object({ userId: z.uuid() }).strict(),
]);

export type AuthSessionRevokedData = z.infer<typeof authSessionRevokedDataSchema>;
