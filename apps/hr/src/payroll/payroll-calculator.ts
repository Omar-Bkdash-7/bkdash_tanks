import { Decimal } from 'decimal.js';

/**
 * The payroll formulas of docs/design/09-hr.md (M5.3), as one pure function.
 *
 * Rule 1:
 * - DAILY: `gross = rate × (PRESENT days + 0.5 × HALF_DAY days + PAID_LEAVE days)`;
 * - MONTHLY: `gross = rate − (rate / days in period) × (ABSENT + UNPAID_LEAVE days)`.
 *
 * Rule 3: overtime pay is the overtime hours times the hourly rate derived from
 * the wage, times the coefficient from configuration. The hourly rate is the
 * day rate over eight hours; for a monthly salary it is the salary over the
 * period's days over eight.
 *
 * Rule 2 is the caller's job: everything here is computed once and stored as a
 * snapshot, so a later formula change never alters an old payroll.
 *
 * Advances arrive already expressed in the item's currency (the service owns the
 * conversion, because the rate rows live there) and are recovered greedily in
 * the order given, capped at what the net can absorb. The remainder is the
 * caller's to carry: the design says an advance the net cannot absorb stays
 * ACTIVE for the following payroll.
 */

export type PayrollPayType = 'DAILY' | 'MONTHLY';

export interface PayrollAttendanceSummary {
  present: number;
  halfDay: number;
  paidLeave: number;
  absent: number;
  unpaidLeave: number;
  /** dec(5,2) on the wire. */
  overtimeHours: string;
}

export interface PayrollAdvanceInput {
  adjustmentId: string;
  /** What is left of the advance, in the item's currency. */
  remaining: string;
}

export interface PayrollCalculatorInput {
  payType: PayrollPayType;
  /** Daily wage or monthly salary. */
  rate: string;
  /** BASE per one unit of the worker's currency. */
  fxRate: string;
  daysInPeriod: number;
  attendance: PayrollAttendanceSummary;
  /** Amounts in the worker's currency, manual adjustments already summed. */
  bonus: string;
  deduction: string;
  overtimeAdjustment: string;
  advances: PayrollAdvanceInput[];
  /** Defaults to 1.5 when the caller has no configuration. */
  overtimeCoefficient?: string;
}

export interface PayrollCalculation {
  daysWorked: string;
  grossAmount: string;
  overtimeAmount: string;
  bonusAmount: string;
  deductionAmount: string;
  advanceRecovered: string;
  netAmount: string;
  netBase: string;
  /** What was taken from each advance, in the item's currency. */
  appliedAdvances: Array<{ adjustmentId: string; taken: string }>;
}

const HOURS_PER_DAY = new Decimal(8);
const DEFAULT_COEFFICIENT = new Decimal('1.5');

function money(value: Decimal): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function calculatePayroll(
  input: PayrollCalculatorInput,
): PayrollCalculation {
  const rate = new Decimal(input.rate);
  const daysInPeriod = new Decimal(input.daysInPeriod);
  const attendance = input.attendance;

  const paidDays =
    input.payType === 'DAILY'
      ? new Decimal(attendance.present)
          .plus(new Decimal(attendance.halfDay).times(0.5))
          .plus(attendance.paidLeave)
      : daysInPeriod.minus(attendance.absent).minus(attendance.unpaidLeave);

  // DAILY pays the days worked; MONTHLY pays the salary minus the unpaid days.
  const gross =
    input.payType === 'DAILY'
      ? rate.times(paidDays)
      : rate.minus(
          rate
            .dividedBy(daysInPeriod)
            .times(new Decimal(attendance.absent).plus(attendance.unpaidLeave)),
        );
  const grossAmount = Decimal.max(gross, 0);

  const dayRate =
    input.payType === 'DAILY' ? rate : rate.dividedBy(daysInPeriod);
  const hourlyRate = dayRate.dividedBy(HOURS_PER_DAY);
  const coefficient =
    input.overtimeCoefficient === undefined
      ? DEFAULT_COEFFICIENT
      : new Decimal(input.overtimeCoefficient);
  const overtime = new Decimal(attendance.overtimeHours)
    .times(hourlyRate)
    .times(coefficient)
    .plus(input.overtimeAdjustment);

  const bonus = new Decimal(input.bonus);
  const deduction = new Decimal(input.deduction);

  // What the net can absorb: never negative, so a deduction larger than the
  // gross floors at zero rather than paying the worker to work.
  const capacity = Decimal.max(
    grossAmount.plus(overtime).plus(bonus).minus(deduction),
    0,
  );

  const appliedAdvances: Array<{ adjustmentId: string; taken: string }> = [];
  let remainingCapacity = capacity;
  let recovered = new Decimal(0);
  for (const advance of input.advances) {
    if (remainingCapacity.lte(0)) {
      break;
    }
    const owed = Decimal.max(new Decimal(advance.remaining), 0);
    const taken = Decimal.min(owed, remainingCapacity);
    if (taken.lte(0)) {
      continue;
    }
    appliedAdvances.push({
      adjustmentId: advance.adjustmentId,
      taken: money(taken),
    });
    remainingCapacity = remainingCapacity.minus(taken);
    recovered = recovered.plus(taken);
  }

  const net = Decimal.max(capacity.minus(recovered), 0);
  const netBase = net.times(input.fxRate);

  return {
    daysWorked: paidDays.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    grossAmount: money(grossAmount),
    overtimeAmount: money(overtime),
    bonusAmount: money(bonus),
    deductionAmount: money(deduction),
    advanceRecovered: money(recovered),
    netAmount: money(net),
    netBase: money(netBase),
    appliedAdvances,
  };
}
