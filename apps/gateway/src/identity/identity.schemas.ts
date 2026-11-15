import { z } from 'zod';
import {
  authLogoutMessageSchema,
  authOtpRequestMessageSchema,
  authOtpVerifyMessageSchema,
  authRefreshMessageSchema,
  authRegisterMessageSchema,
  authUserCreateFieldsSchema,
  authUserSetPermissionsMessageSchema,
  authUserSetStatusMessageSchema,
  userRoleSchema,
  userStatusSchema,
} from '@bkdash/contracts';

/**
 * The HTTP bodies of the identity routes (docs/tasks/m1.md M1.9), derived
 * from the RPC message schemas: the gateway accepts EXACTLY the fields auth
 * consumes and nothing else — the audit context (`ip`, `userAgent`) and the
 * management `actor` are server-derived (the socket and the verified token's
 * `sub`, never the client's word), so the `.omit` removes them here and the
 * controller puts the real values back.
 *
 * Every schema inherits the message's `.strict()`: an unknown field is a 400
 * `Validation failed` from the shared `ZodValidationPipe`, not a silently
 * ignored key.
 */

const auditFields = { ip: true, userAgent: true } as const;

export const registerBodySchema = authRegisterMessageSchema.omit(auditFields);
export type RegisterBody = z.infer<typeof registerBodySchema>;

export const requestOtpBodySchema = authOtpRequestMessageSchema.omit(auditFields);
export type RequestOtpBody = z.infer<typeof requestOtpBodySchema>;

export const verifyOtpBodySchema = authOtpVerifyMessageSchema.omit(auditFields);
export type VerifyOtpBody = z.infer<typeof verifyOtpBodySchema>;

export const refreshBodySchema = authRefreshMessageSchema.omit(auditFields);
export type RefreshBody = z.infer<typeof refreshBodySchema>;

export const logoutBodySchema = authLogoutMessageSchema.omit(auditFields);
export type LogoutBody = z.infer<typeof logoutBodySchema>;

/**
 * `POST /v1/users`: the contract's account fields plus the STAFF-only rule,
 * so an ADMIN-with-permissions body is a 400 here instead of a contract
 * violation at the broker boundary (docs/design/04-auth.md: ADMIN holds the
 * catalog implicitly).
 */
export const createUserBodySchema = authUserCreateFieldsSchema.refine(
  (body) => body.role !== 'ADMIN' || !body.permissions?.length,
  'permissions apply to STAFF only — ADMIN holds the catalog implicitly',
);
export type CreateUserBody = z.infer<typeof createUserBodySchema>;

export const setPermissionsBodySchema =
  authUserSetPermissionsMessageSchema.omit({
    actor: true,
    userId: true,
    ...auditFields,
  });
export type SetPermissionsBody = z.infer<typeof setPermissionsBodySchema>;

export const setStatusBodySchema = authUserSetStatusMessageSchema.omit({
  actor: true,
  userId: true,
  ...auditFields,
});
export type SetStatusBody = z.infer<typeof setStatusBodySchema>;

/**
 * `GET /v1/users` query: the list message minus the actor, with COERCED
 * paging (HTTP query values are strings) and the contract's defaults
 * (newest first, 20 per page). `.strict()` rejects an unknown query
 * parameter — a typo must not silently return an unfiltered page.
 */
export const listUsersQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
    role: userRoleSchema.optional(),
    status: userStatusSchema.optional(),
  })
  .strict();
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

/** The `:userId` route parameter, validated before it reaches a message. */
export const userIdParamSchema = z.uuid();
