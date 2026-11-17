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

/** Staff/admin account created by an ADMIN (M1.6) — consumer: notification. */
export const AUTH_USER_CREATED_EVENT = 'auth.user.created.v1';

/** The closed role set of the users table (docs/design/04-auth.md). */
export const userRoleSchema = z.enum(['ADMIN', 'STAFF', 'CUSTOMER']);

/** The role values, for consumers typing claims and role metadata. */
export type UserRole = z.infer<typeof userRoleSchema>;

/** The closed status set of the users table. */
export const userStatusSchema = z.enum(['PENDING', 'ACTIVE', 'SUSPENDED']);

/**
 * Data of the catalog row: `userId, email, role, locale (staff invitation)`.
 * Deliberately NO fullName/phone — the invitation email needs the address
 * and the language only.
 */
export const authUserCreatedDataSchema = z
  .object({
    userId: z.uuid(),
    email: z.string().max(254),
    role: userRoleSchema,
    locale: z.enum(['ar', 'en']),
  })
  .strict();

export type AuthUserCreatedData = z.infer<typeof authUserCreatedDataSchema>;

/** Status transitions (M1.6 suspend/activate) — consumers: sales, gateway. */
export const AUTH_USER_STATUS_CHANGED_EVENT = 'auth.user.status-changed.v1';

export const authUserStatusChangedDataSchema = z
  .object({
    userId: z.uuid(),
    from: userStatusSchema,
    to: userStatusSchema,
  })
  .strict();

export type AuthUserStatusChangedData = z.infer<
  typeof authUserStatusChangedDataSchema
>;

/**
 * The catalogue row changed (M2.2) — consumers: sales and the gateway, which
 * keep their own SKU/name snapshot so a document or a list row does not need a
 * synchronous call to inventory. `changeType` says what happened; ARCHIVED is
 * an item taken out of the catalogue, never a deleted row.
 */
export const INVENTORY_ITEM_CHANGED_EVENT = 'inventory.item.changed.v1';

export const inventoryItemChangedDataSchema = z
  .object({
    itemId: z.uuid(),
    changeType: z.enum(['CREATED', 'UPDATED', 'ARCHIVED']),
    sku: z.string().min(1).max(40),
    name: z.string().min(1).max(160),
    type: z.enum(['RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD']),
    unitCode: z.string().min(1).max(10),
  })
  .strict();

export type InventoryItemChangedData = z.infer<
  typeof inventoryItemChangedDataSchema
>;

export type InventoryItemChangeType = InventoryItemChangedData['changeType'];

/**
 * The balance crossed below `minStockLevel` (M2.5) — consumer: notification.
 * Published ONCE per crossing, in the same transaction as the movement that
 * caused it, and again only after the balance recovered above the threshold
 * (docs/design/05-inventory.md rule 5, `lowStockAlertedAt`).
 */
export const INVENTORY_STOCK_LOW_EVENT = 'inventory.stock-low.v1';

export const inventoryStockLowDataSchema = z
  .object({
    itemId: z.uuid(),
    sku: z.string().min(1).max(40),
    onHand: z.string(),
    minStockLevel: z.string(),
  })
  .strict();

export type InventoryStockLowData = z.infer<typeof inventoryStockLowDataSchema>;
