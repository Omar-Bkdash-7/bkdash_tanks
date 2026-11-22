import { z } from 'zod';

/**
 * The live dashboard's answer (M5.9.2). It is a gateway composition, not a
 * service message, so its schema lives here — the same place the identity
 * routes keep theirs.
 *
 * Every part is either present or explicitly missing: a service that is down
 * marks its section `{ ok: false, reason }` and the rest of the dashboard still
 * renders. `partial` says whether that happened without walking the parts.
 */

/** Why one part is missing. `unavailable` = the broker, `timeout` = too slow. */
export const dashboardFailureSchema = z.enum(['unavailable', 'timeout', 'failed']);
export type DashboardFailure = z.infer<typeof dashboardFailureSchema>;

function partSchema<T extends z.ZodType>(data: T) {
  return z.union([
    z.object({ ok: z.literal(true), data }).strict(),
    z.object({ ok: z.literal(false), reason: dashboardFailureSchema }).strict(),
  ]);
}

/** Receivables: what every customer owes, in the base currency. */
export const dashboardCustomersSchema = z
  .object({
    totalExposureBase: z.string(),
    customers: z.number().int().min(0),
    overLimit: z.number().int().min(0),
    /** The secondary-currency rate the owners were asked to convert with. */
    fxRate: z.string().nullable(),
  })
  .strict();
export type DashboardCustomers = z.infer<typeof dashboardCustomersSchema>;

/** Payables: what is still open on the suppliers' invoices, per currency. */
export const dashboardSuppliersSchema = z
  .object({
    payables: z.array(
      z.object({ currency: z.string(), outstanding: z.string() }).strict(),
    ),
    buckets: z.array(
      z.object({ bucket: z.string(), outstanding: z.string() }).strict(),
    ),
  })
  .strict();
export type DashboardSuppliers = z.infer<typeof dashboardSuppliersSchema>;

/** Stock: the costed value of what is on hand, and what is running low. */
export const dashboardStockSchema = z
  .object({
    items: z.number().int().min(0),
    lowStock: z.number().int().min(0),
    valueBase: z.string(),
    /** True when the page cap stopped the sum before the last item. */
    truncated: z.boolean(),
  })
  .strict();
export type DashboardStock = z.infer<typeof dashboardStockSchema>;

/** Cash: each account's balance, and the total per currency. */
export const dashboardAccountsSchema = z
  .object({
    accounts: z.array(
      z
        .object({
          accountId: z.uuid(),
          code: z.string(),
          name: z.string(),
          currency: z.string(),
          balance: z.string(),
        })
        .strict(),
    ),
    totals: z.array(
      z.object({ currency: z.string(), balance: z.string() }).strict(),
    ),
    truncated: z.boolean(),
  })
  .strict();
export type DashboardAccounts = z.infer<typeof dashboardAccountsSchema>;

/** Today's invoiced revenue, in the base currency (finance's projection). */
export const dashboardTodaySalesSchema = z
  .object({ revenueBase: z.string() })
  .strict();
export type DashboardTodaySales = z.infer<typeof dashboardTodaySalesSchema>;

export const dashboardResponseSchema = z
  .object({
    generatedAt: z.iso.datetime(),
    /** The factory's calendar day the parts describe. */
    businessDate: z.iso.date(),
    baseCurrency: z.string(),
    partial: z.boolean(),
    customers: partSchema(dashboardCustomersSchema),
    suppliers: partSchema(dashboardSuppliersSchema),
    stock: partSchema(dashboardStockSchema),
    accounts: partSchema(dashboardAccountsSchema),
    todaySales: partSchema(dashboardTodaySalesSchema),
  })
  .strict();

export type DashboardResponse = z.infer<typeof dashboardResponseSchema>;
