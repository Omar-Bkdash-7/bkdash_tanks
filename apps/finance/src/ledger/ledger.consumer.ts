import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
  HR_WAGE_PAID_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_PAYMENT_VOIDED_EVENT,
  hrAdvancePaidDataSchema,
  hrAdvanceVoidedDataSchema,
  hrWagePaidDataSchema,
  procurementSupplierPaymentRecordedDataSchema,
  procurementSupplierPaymentVoidedDataSchema,
  salesPaymentReceivedDataSchema,
  salesPaymentVoidedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { PoisonMessageError } from '@bkdash/messaging';
import { IdempotentConsumer } from '@bkdash/outbox';
import type { RawSqlClient } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Logger as PinoLogger } from 'pino';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** The queue pair of one producer (12-events `<consumer>.<producer>`). */
export const FINANCE_SALES_QUEUE = 'finance.sales';
export const FINANCE_SALES_DLQ = 'finance.sales.dlq';
export const FINANCE_PROCUREMENT_QUEUE = 'finance.procurement';
export const FINANCE_PROCUREMENT_DLQ = 'finance.procurement.dlq';
export const FINANCE_HR_QUEUE = 'finance.hr';
export const FINANCE_HR_DLQ = 'finance.hr.dlq';

/** Booked ledger source types; the void events carry only the id. */
export const LEDGER_SOURCE_SALES_PAYMENT = 'SalesPayment';
export const LEDGER_SOURCE_SUPPLIER_PAYMENT = 'SupplierPayment';
export const LEDGER_SOURCE_WAGE_ADJUSTMENT = 'WageAdjustment';
export const LEDGER_SOURCE_PAYROLL_ITEM = 'PayrollItem';

interface LedgerConsumerOptions {
  client: PrismaService;
  queue: string;
  dlq: string;
  logger?: PinoLogger;
}

interface AccountRow {
  id: string;
  currency: string;
}

/**
 * The money-ledger consumers (M5.7, `ledger_entries` and rule 4 of
 * 10-finance.md).
 *
 * finance books what the other services report, and it books it as a fact:
 *
 * - `sales.payment.received.v1` → `+tenderAmount` on the account
 *   (`CUSTOMER_PAYMENT`), `sales.payment.voided.v1` → the mirror;
 * - `procurement.supplier-payment.recorded.v1` → `-tenderAmount`
 *   (`SUPPLIER_PAYMENT`), its voided event → the mirror;
 * - `hr.advance.paid.v1` → `-amount` (`ADVANCE_PAYMENT`) and
 *   `hr.wage.paid.v1` → `-netAmount` (`WAGE_PAYMENT`), their voided events →
 *   the mirrors.
 *
 * **The account** is the event's `accountId` when it names one, otherwise the
 * DEFAULT account of the tender currency (rule 4). Accounts are never created
 * automatically: a payment in a currency with no default, or naming an account
 * that does not exist or is in another currency, is a `PoisonMessageError` —
 * logged as an alert and sent straight to the DLQ instead of retrying three
 * times against the same unchanged data.
 *
 * **Idempotency** comes from two places: `processed_messages` (the same event
 * delivered twice) and the entry's own `idempotencyKey`, derived from the
 * business fact (`ledger:sales:payment:<id>`) — so a NEW event id describing an
 * already-booked payment adds nothing. The reversal key extends the original
 * entry's id, so a repeated void books no second mirror.
 */
export class LedgerConsumer extends IdempotentConsumer {
  private readonly logger?: PinoLogger;

  constructor(channel: import('amqplib').Channel, options: LedgerConsumerOptions) {
    super(channel, options.queue, options.dlq, {
      consumerName: 'finance-ledger',
      client: options.client,
    });
    this.logger = options.logger;
  }

  protected async apply(
    tx: RawSqlClient,
    envelope: EventEnvelope,
  ): Promise<void> {
    const client = tx as unknown as Prisma.TransactionClient;

    if (envelope.type === SALES_PAYMENT_RECEIVED_EVENT) {
      const data = salesPaymentReceivedDataSchema.parse(envelope.data);
      const account = await this.accountFor(
        client,
        data.accountId,
        data.tenderCurrency,
        envelope,
      );
      await this.book(client, {
        account,
        entryType: 'CUSTOMER_PAYMENT',
        sourceService: 'sales',
        sourceType: LEDGER_SOURCE_SALES_PAYMENT,
        sourceId: data.paymentId,
        idempotencyKey: `ledger:sales:payment:${data.paymentId}`,
        amount: data.tenderAmount,
        fxRate: data.fxRate,
        amountBase: data.baseAmount,
        counterpartyType: 'CUSTOMER',
        counterpartyId: data.customerId,
        counterpartyName: data.customerName,
        businessDate: data.businessDate,
        occurredAt: envelope.occurredAt,
        description: `Customer payment ${data.paymentId} (${data.method})`,
      });
      return;
    }

    if (envelope.type === SALES_PAYMENT_VOIDED_EVENT) {
      const data = salesPaymentVoidedDataSchema.parse(envelope.data);
      await this.reverse(
        client,
        LEDGER_SOURCE_SALES_PAYMENT,
        data.paymentId,
        envelope,
      );
      return;
    }

    if (envelope.type === PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT) {
      const data = procurementSupplierPaymentRecordedDataSchema.parse(
        envelope.data,
      );
      const account = await this.accountFor(
        client,
        data.accountId,
        data.tenderCurrency,
        envelope,
      );
      await this.book(client, {
        account,
        entryType: 'SUPPLIER_PAYMENT',
        sourceService: 'procurement',
        sourceType: LEDGER_SOURCE_SUPPLIER_PAYMENT,
        sourceId: data.paymentId,
        idempotencyKey: `ledger:procurement:payment:${data.paymentId}`,
        amount: new Decimal(data.tenderAmount).negated().toFixed(2),
        fxRate: data.fxRate,
        amountBase: new Decimal(data.baseAmount).negated().toFixed(2),
        counterpartyType: 'SUPPLIER',
        counterpartyId: data.supplierId,
        counterpartyName: data.supplierName,
        businessDate: data.businessDate,
        occurredAt: envelope.occurredAt,
        description: `Supplier payment ${data.paymentId} (${data.method})`,
      });
      return;
    }

    if (envelope.type === PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT) {
      const data = procurementSupplierPaymentVoidedDataSchema.parse(
        envelope.data,
      );
      await this.reverse(
        client,
        LEDGER_SOURCE_SUPPLIER_PAYMENT,
        data.paymentId,
        envelope,
      );
      return;
    }

    if (envelope.type === HR_ADVANCE_PAID_EVENT) {
      const data = hrAdvancePaidDataSchema.parse(envelope.data);
      const account = await this.accountFor(
        client,
        data.accountId,
        data.currency,
        envelope,
      );
      const base = this.baseOf(data.amount, data.fxRate);
      await this.book(client, {
        account,
        entryType: 'ADVANCE_PAYMENT',
        sourceService: 'hr',
        sourceType: LEDGER_SOURCE_WAGE_ADJUSTMENT,
        sourceId: data.adjustmentId,
        idempotencyKey: `ledger:hr:advance:${data.adjustmentId}`,
        amount: new Decimal(data.amount).negated().toFixed(2),
        fxRate: data.fxRate,
        amountBase: base.negated().toFixed(2),
        counterpartyType: 'WORKER',
        counterpartyId: data.workerId,
        counterpartyName: data.workerName,
        businessDate: data.businessDate,
        occurredAt: envelope.occurredAt,
        description: `Advance ${data.adjustmentId} to ${data.workerName}`,
      });
      return;
    }

    if (envelope.type === HR_ADVANCE_VOIDED_EVENT) {
      const data = hrAdvanceVoidedDataSchema.parse(envelope.data);
      await this.reverse(
        client,
        LEDGER_SOURCE_WAGE_ADJUSTMENT,
        data.adjustmentId,
        envelope,
      );
      return;
    }

    if (envelope.type === HR_WAGE_PAID_EVENT) {
      const data = hrWagePaidDataSchema.parse(envelope.data);
      const account = await this.accountFor(
        client,
        data.accountId,
        data.currency,
        envelope,
      );
      const base = this.baseOf(data.netAmount, data.fxRate);
      await this.book(client, {
        account,
        entryType: 'WAGE_PAYMENT',
        sourceService: 'hr',
        sourceType: LEDGER_SOURCE_PAYROLL_ITEM,
        sourceId: data.payrollItemId,
        idempotencyKey: `ledger:hr:wage:${data.payrollItemId}`,
        amount: new Decimal(data.netAmount).negated().toFixed(2),
        fxRate: data.fxRate,
        amountBase: base.negated().toFixed(2),
        counterpartyType: 'WORKER',
        counterpartyId: data.workerId,
        counterpartyName: data.workerName,
        businessDate: data.businessDate,
        occurredAt: envelope.occurredAt,
        description: `Wage ${data.periodName} to ${data.workerName}`,
      });
      return;
    }

    // The queue is bound to its producer's patterns; anything else is a
    // topology mistake — ack it rather than spinning on it.
    this.logger?.warn(
      { type: envelope.type, queue: this.queue },
      'finance.ledger.unexpected_event',
    );
  }

  /**
   * Rule 4: the event's account, else the currency's default. An account that
   * cannot be found, is in another currency, or a currency without a default is
   * a fact the retry cannot fix — alert and DLQ.
   */
  private async accountFor(
    tx: Prisma.TransactionClient,
    accountId: string | null,
    currency: string,
    envelope: EventEnvelope,
  ): Promise<AccountRow> {
    if (accountId !== null) {
      const named = await tx.financialAccount.findUnique({
        where: { id: accountId },
        select: { id: true, currency: true },
      });
      if (named === null) {
        throw this.poison(envelope, `account ${accountId} does not exist`);
      }
      if (named.currency !== currency) {
        throw this.poison(
          envelope,
          `account ${accountId} is ${named.currency}, the event is ${currency}`,
        );
      }
      return named;
    }

    const defaultAccount = await tx.financialAccount.findFirst({
      where: { currency, isDefault: true },
      select: { id: true, currency: true },
    });
    if (defaultAccount === null) {
      throw this.poison(envelope, `no default account for ${currency}`);
    }
    return defaultAccount;
  }

  /** Logs the alert and returns the error that routes the event to the DLQ. */
  private poison(envelope: EventEnvelope, reason: string): PoisonMessageError {
    this.logger?.error(
      {
        eventId: envelope.id,
        type: envelope.type,
        correlationId: envelope.correlationId,
        reason,
      },
      'finance.ledger.missing_account',
    );
    return new PoisonMessageError(`finance ledger: ${reason}`);
  }

  /**
   * One signed entry. A unique `idempotencyKey` hit means the fact is already
   * booked by an earlier event id: nothing is written, nothing is thrown.
   */
  private async book(
    tx: Prisma.TransactionClient,
    entry: {
      account: AccountRow;
      entryType:
        | 'CUSTOMER_PAYMENT'
        | 'SUPPLIER_PAYMENT'
        | 'ADVANCE_PAYMENT'
        | 'WAGE_PAYMENT';
      sourceService: string;
      sourceType: string;
      sourceId: string;
      idempotencyKey: string;
      amount: string;
      fxRate: string;
      amountBase: string;
      counterpartyType: 'CUSTOMER' | 'SUPPLIER' | 'WORKER';
      counterpartyId: string;
      counterpartyName: string;
      businessDate: string;
      occurredAt: string;
      description: string;
    },
  ): Promise<void> {
    try {
      await tx.ledgerEntry.create({
        data: {
          accountId: entry.account.id,
          amount: entry.amount,
          currency: entry.account.currency,
          fxRate: entry.fxRate,
          amountBase: entry.amountBase,
          entryType: entry.entryType,
          sourceService: entry.sourceService,
          sourceType: entry.sourceType,
          sourceId: entry.sourceId,
          counterpartyType: entry.counterpartyType,
          counterpartyId: entry.counterpartyId,
          counterpartyName: entry.counterpartyName,
          idempotencyKey: entry.idempotencyKey,
          businessDate: new Date(`${entry.businessDate}T00:00:00.000Z`),
          occurredAt: new Date(entry.occurredAt),
          description: entry.description,
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      this.logger?.info(
        { key: entry.idempotencyKey },
        'finance.ledger.already_booked',
      );
    }
  }

  /**
   * The mirror of everything that came from one document. A void that arrives
   * before the payment it reverses has nothing to mirror yet: that is a retry,
   * not a poison message (the payment event is still in flight or being
   * redelivered).
   */
  private async reverse(
    tx: Prisma.TransactionClient,
    sourceType: string,
    sourceId: string,
    envelope: EventEnvelope,
  ): Promise<void> {
    const originals = await tx.ledgerEntry.findMany({
      where: { sourceType, sourceId, reversalOfId: null },
      orderBy: { occurredAt: 'asc' },
    });
    if (originals.length === 0) {
      throw new Error(
        `finance ledger: nothing booked for ${sourceType} ${sourceId} to reverse`,
      );
    }

    for (const original of originals) {
      try {
        await tx.ledgerEntry.create({
          data: {
            accountId: original.accountId,
            amount: new Decimal(original.amount.toString()).negated().toFixed(2),
            currency: original.currency,
            fxRate: original.fxRate.toString(),
            amountBase: new Decimal(original.amountBase.toString())
              .negated()
              .toFixed(2),
            entryType: original.entryType,
            sourceService: original.sourceService,
            sourceType: original.sourceType,
            sourceId: original.sourceId,
            counterpartyType: original.counterpartyType,
            counterpartyId: original.counterpartyId,
            counterpartyName: original.counterpartyName,
            reversalOfId: original.id,
            idempotencyKey: `ledger:void:${original.id}`,
            businessDate: original.businessDate,
            occurredAt: new Date(envelope.occurredAt),
            description: `Reversal of ${original.idempotencyKey}`,
          },
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }

  /** `amount × fxRate`, two decimals, for the events that carry no base amount. */
  private baseOf(amount: string, fxRate: string): Decimal {
    return new Decimal(amount)
      .times(new Decimal(fxRate))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }
}

/** A `P2002` from any Prisma client generation (the shape is duck-typed). */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
