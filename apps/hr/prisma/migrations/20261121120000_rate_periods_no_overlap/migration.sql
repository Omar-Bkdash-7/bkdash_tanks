-- 09-hr.md `worker_rates`: "Overlapping periods are prevented by an exclusion
-- constraint written in the migration."
--
-- `btree_gist` is a trusted extension since PostgreSQL 13, so the service's own
-- role can create it without superuser (needed because the migration Job runs
-- as `bkdash_hr_user`, not as the cluster owner). `daterange(from, to, '[]')`
-- includes both ends: a rate ending 2026-01-31 and the next starting 2026-02-01
-- do not overlap, two periods sharing one day do. An open end (`effective_to`
-- NULL) becomes infinity, so a rate with no end conflicts with any later one.
--
-- The unique (worker_id, effective_from) index already refuses two rates that
-- START on the same day; this is the wider rule the design asks for.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "worker_rates"
  ADD CONSTRAINT "worker_rates_no_overlap"
  EXCLUDE USING gist (
    "worker_id" WITH =,
    daterange("effective_from", COALESCE("effective_to", 'infinity'::date), '[]') WITH &&
  );

-- 02-conventions.md: the numeric rules Prisma cannot declare live in SQL.
-- A wage is never negative, an adjustment is never zero or negative, an
-- exchange rate is positive, and overtime is never negative.
ALTER TABLE "worker_rates"
  ADD CONSTRAINT "worker_rates_rate_non_negative" CHECK ("rate" >= 0);

ALTER TABLE "wage_adjustments"
  ADD CONSTRAINT "wage_adjustments_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "wage_adjustments"
  ADD CONSTRAINT "wage_adjustments_fx_rate_positive" CHECK ("fx_rate" > 0);

ALTER TABLE "attendance_records"
  ADD CONSTRAINT "attendance_records_overtime_non_negative"
  CHECK ("overtime_hours" >= 0);

ALTER TABLE "payroll_items"
  ADD CONSTRAINT "payroll_items_fx_rate_positive" CHECK ("fx_rate" > 0);
