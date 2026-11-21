-- 09-hr.md `wage_adjustments`: "An advance is ... deducted from the next
-- payroll. Whatever the net pay cannot absorb stays ACTIVE for the following
-- payroll."
--
-- Keeping the row ACTIVE is not enough on its own: a payroll that takes half an
-- advance has to remember which half. `amount` stays the amount that was paid
-- out (rewriting it would lose what the worker received and make the audit row
-- disagree with the table), so the recovered part lives in this column and the
-- remainder is `amount - recovered_amount`.
--
-- Default 0 keeps every existing row correct: nothing has been recovered yet.
ALTER TABLE "wage_adjustments"
  ADD COLUMN "recovered_amount" DECIMAL(18, 2) NOT NULL DEFAULT 0;

ALTER TABLE "wage_adjustments"
  ADD CONSTRAINT "wage_adjustments_recovered_range"
  CHECK ("recovered_amount" >= 0 AND "recovered_amount" <= "amount");
