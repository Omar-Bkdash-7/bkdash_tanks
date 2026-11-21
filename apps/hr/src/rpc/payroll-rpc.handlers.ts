import {
  parsePayrollItemPayMessage,
  parsePayrollPeriodApproveMessage,
  parsePayrollPeriodCalculateMessage,
  parsePayrollPeriodCancelMessage,
  parsePayrollPeriodCreateMessage,
  parsePayrollPeriodGetMessage,
  parsePayrollPeriodsListMessage,
  type PayrollItemPayResponse,
  type PayrollPeriodApproveResponse,
  type PayrollPeriodCalculateResponse,
  type PayrollPeriodCancelResponse,
  type PayrollPeriodCreateResponse,
  type PayrollPeriodGetResponse,
  type PayrollPeriodsListResponse,
} from '@bkdash/contracts';
import type { PayrollService } from '../payroll/payroll.service.js';

/**
 * Parses one queue payload and delegates to the payroll service (the workers
 * handlers' convention). `async` on purpose: a `ZodError` from `parse` becomes
 * a rejection, which is the shape the RpcServer's try/catch expects.
 *
 * Approval and payment (`payroll:approve`, `payroll:pay`) are M5.4; the gateway
 * claims are checked there (M5.4's routes).
 */
export class PayrollRpcHandlers {
  constructor(private readonly payroll: PayrollService) {}

  async handleCreate(raw: unknown): Promise<PayrollPeriodCreateResponse> {
    return this.payroll.create(parsePayrollPeriodCreateMessage(raw));
  }

  async handleCalculate(raw: unknown): Promise<PayrollPeriodCalculateResponse> {
    return this.payroll.calculate(parsePayrollPeriodCalculateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<PayrollPeriodGetResponse> {
    return this.payroll.get(parsePayrollPeriodGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<PayrollPeriodsListResponse> {
    return this.payroll.list(parsePayrollPeriodsListMessage(raw));
  }

  async handleApprove(raw: unknown): Promise<PayrollPeriodApproveResponse> {
    return this.payroll.approve(parsePayrollPeriodApproveMessage(raw));
  }

  async handleCancel(raw: unknown): Promise<PayrollPeriodCancelResponse> {
    return this.payroll.cancel(parsePayrollPeriodCancelMessage(raw));
  }

  async handlePayItem(raw: unknown): Promise<PayrollItemPayResponse> {
    return this.payroll.payItem(parsePayrollItemPayMessage(raw));
  }
}
