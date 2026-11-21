import { calculatePayroll, type PayrollCalculatorInput } from './payroll-calculator.js';

/**
 * M5.3's table of expected results (docs/tasks/m5.md): a daily worker, a
 * monthly worker, absence and overtime, an advance larger than the net, and a
 * worker paid in the secondary currency with an exchange rate.
 */

const baseAttendance = {
  present: 0,
  halfDay: 0,
  paidLeave: 0,
  absent: 0,
  unpaidLeave: 0,
  overtimeHours: '0',
};

function input(overrides: Partial<PayrollCalculatorInput>): PayrollCalculatorInput {
  return {
    payType: 'DAILY',
    rate: '100',
    fxRate: '1',
    daysInPeriod: 30,
    attendance: baseAttendance,
    bonus: '0',
    deduction: '0',
    overtimeAdjustment: '0',
    advances: [],
    overtimeCoefficient: '1.5',
    ...overrides,
  };
}

describe('calculatePayroll (09-hr.md rules 1 and 3)', () => {
  it('pays a daily worker for present, half and paid-leave days', () => {
    const result = calculatePayroll(
      input({
        attendance: {
          ...baseAttendance,
          present: 22,
          halfDay: 2,
          paidLeave: 1,
          absent: 3,
        },
      }),
    );

    // 22 + 0.5 × 2 + 1 = 24 paid days at 100.
    expect(result.daysWorked).toBe('24.00');
    expect(result.grossAmount).toBe('2400.00');
    expect(result.netAmount).toBe('2400.00');
    expect(result.netBase).toBe('2400.00');
  });

  it('pays a monthly worker the salary minus the unpaid days', () => {
    const result = calculatePayroll(
      input({
        payType: 'MONTHLY',
        rate: '30000',
        daysInPeriod: 30,
        attendance: { ...baseAttendance, present: 27, absent: 2, unpaidLeave: 1 },
      }),
    );

    // 30000 − (30000 / 30) × 3 = 27000.
    expect(result.daysWorked).toBe('27.00');
    expect(result.grossAmount).toBe('27000.00');
    expect(result.netAmount).toBe('27000.00');
  });

  it('adds overtime at the configured coefficient', () => {
    const daily = calculatePayroll(
      input({
        attendance: { ...baseAttendance, present: 20, overtimeHours: '4' },
      }),
    );
    // Hourly = 100 / 8 = 12.5; 4 h × 1.5 = 75.
    expect(daily.overtimeAmount).toBe('75.00');
    expect(daily.netAmount).toBe('2075.00');

    const monthly = calculatePayroll(
      input({
        payType: 'MONTHLY',
        rate: '30000',
        daysInPeriod: 30,
        attendance: { ...baseAttendance, present: 30, overtimeHours: '2' },
        overtimeCoefficient: '2',
      }),
    );
    // Hourly = 30000 / 30 / 8 = 125; 2 h × 2 = 500.
    expect(monthly.overtimeAmount).toBe('500.00');
    expect(monthly.netAmount).toBe('30500.00');
  });

  it('recovers a bonus and a deduction before the advance', () => {
    const result = calculatePayroll(
      input({
        attendance: { ...baseAttendance, present: 20 },
        bonus: '500',
        deduction: '100',
        overtimeAdjustment: '50',
        advances: [{ adjustmentId: 'a1', remaining: '300' }],
      }),
    );

    // 2000 + 0 (no hours) + 500 − 100 + 50 = 2450; 300 recovered.
    expect(result.grossAmount).toBe('2000.00');
    expect(result.bonusAmount).toBe('500.00');
    expect(result.deductionAmount).toBe('100.00');
    expect(result.overtimeAmount).toBe('50.00');
    expect(result.advanceRecovered).toBe('300.00');
    expect(result.netAmount).toBe('2150.00');
    expect(result.appliedAdvances).toEqual([{ adjustmentId: 'a1', taken: '300.00' }]);
  });

  it('caps recovery at the net and reports what the remainder cannot cover', () => {
    const result = calculatePayroll(
      input({
        attendance: { ...baseAttendance, present: 1 },
        advances: [
          { adjustmentId: 'a1', remaining: '500' },
          { adjustmentId: 'a2', remaining: '200' },
        ],
      }),
    );

    // Net 100: the first advance takes all of it; the second gets nothing.
    expect(result.advanceRecovered).toBe('100.00');
    expect(result.netAmount).toBe('0.00');
    expect(result.appliedAdvances).toEqual([{ adjustmentId: 'a1', taken: '100.00' }]);
  });

  it('converts the net into base with the supplied rate', () => {
    const result = calculatePayroll(
      input({
        rate: '10',
        fxRate: '15000',
        attendance: { ...baseAttendance, present: 10, overtimeHours: '2' },
      }),
    );

    // 100 + (2 × 1.25 × 1.5) = 103.75 in USD; × 15000 = 1 556 250.
    expect(result.grossAmount).toBe('100.00');
    expect(result.overtimeAmount).toBe('3.75');
    expect(result.netAmount).toBe('103.75');
    expect(result.netBase).toBe('1556250.00');
  });

  it('floors a deduction larger than the gross at zero instead of going negative', () => {
    const result = calculatePayroll(
      input({ attendance: { ...baseAttendance, present: 1 }, deduction: '500' }),
    );
    expect(result.netAmount).toBe('0.00');
    expect(result.netBase).toBe('0.00');
  });
});
