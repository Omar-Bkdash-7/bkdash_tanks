import {
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_PAYMENT_VOIDED_EVENT,
  makeEventEnvelope,
  newEventId,
  salesPaymentCreateResponseSchema,
  type SalesPaymentCreateMessage,
  type SalesPaymentCreateResponse,
  type SalesPaymentGetMessage,
  type SalesPaymentGetResponse,
  type SalesPaymentSnapshot,
  type SalesPaymentsListMessage,
  type SalesPaymentsListResponse,
  type SalesPaymentVoidMessage,
  type SalesPaymentVoidResponse,
  type PaymentAllocationSnapshot,
  salesPaymentVoidResponseSchema,
} from '@bkdash/contracts';
import { businessDate, formatDocNo, nextDocNo } from '@bkdash/common';
import { claim, complete, discard, readLive, requestHash } from '@bkdash/idempotency';
import {
  Money,
  currencyOf,
  decimalOf,
  getMoneyConfiguration,
  toBase,
} from '@bkdash/money';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recomputeInvoicePaid } from './invoice-balance.js';

/**
 * Customer receipts and allocation (M4.8, docs/design/08-sales.md `payments`,
 * `payment_allocations`, rules 2, 3 and 8; flow 4 of 13-flows.md).
 *
 * A receipt has two sides (02-conventions.md §3): the tender — what was
 * actually handed over, in its own currency with `fxRate` = BASE per tender
 * unit — and the settle side, the debt it settles. Allocations only ever touch
 * invoices in the settle currency (which is the invoice currency), and what no
 * invoice absorbs stays a credit balance of the customer (rule 3): it is
 * reported as `unallocated` and can settle a later invoice without a new
 * ledger entry.
 *
 * One transaction writes everything: the payment, its allocations, the
 * NEGATIVE `PAYMENT` ledger entry in the settle currency, the invoices' cached
 * `paidAmount`/`paymentStatus` and `sales.payment.received.v1`. Voiding
 * reverses the entry (`PAYMENT_VOID`), voids the allocations, recomputes the
 * invoices and publishes `.voided.v1`.
 *
 * `idempotencyKey` rides the shared `idempotency_keys` table (the M0.6 one,
 * the same store the HTTP interceptor uses): the first request claims the key,
 * a repeat with the same body replays the stored answer, and a repeat with a
 * different body is `key_conflict`.
 */

export interface CustomerPaymentsServiceOptions {
  prisma: PrismaService;
  outbox: OutboxService;
  /** `FACTORY_TIMEZONE`: the calendar a default payment date comes from. */
  timeZone: string;
  now?: () => Date;
}

const PAYMENT_INCLUDE = {
  allocations: {
    where: { voidedAt: null },
    orderBy: { createdAt: 'asc' },
    include: { invoice: { select: { invoiceNo: true } } },
  },
} satisfies Prisma.PaymentInclude;

type PaymentWithAllocations = Prisma.PaymentGetPayload<{
  include: typeof PAYMENT_INCLUDE;
}>;

/** The idempotency scopes of `sales.payments.create` / `.void`. */
const CREATE_SCOPE = 'sales.payments.create';
const VOID_SCOPE = 'sales.payments.void';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

/** Where a receipt's money must land (base or secondary only). */
function assertCurrency(currency: string): void {
  const config = getMoneyConfiguration();
  if (
    currency !== config.baseCurrency &&
    currency !== config.secondaryCurrency
  ) {
    throw new Error(`invalid_currency: ${currency}`);
  }
  currencyOf(currency);
}

function toAllocationSnapshot(
  row: PaymentWithAllocations['allocations'][number],
): PaymentAllocationSnapshot {
  return {
    allocationId: row.id,
    invoiceId: row.invoiceId,
    invoiceNo: row.invoice.invoiceNo,
    amount: row.amount.toString(),
  };
}

function toSnapshot(row: PaymentWithAllocations): SalesPaymentSnapshot {
  const allocated = row.allocations.reduce(
    (sum, allocation) => sum.plus(decimalOf(allocation.amount)),
    decimalOf(0),
  );
  return {
    paymentId: row.id,
    receiptNo: row.receiptNo,
    customerId: row.customerId,
    status: row.status,
    paymentDate: isoDate(row.paymentDate),
    tenderCurrency: row.tenderCurrency,
    tenderAmount: row.tenderAmount.toString(),
    fxRate: row.fxRate.toString(),
    baseAmount: row.baseAmount.toString(),
    settleCurrency: row.settleCurrency,
    settleAmount: row.settleAmount.toString(),
    method: row.method,
    accountId: row.accountId,
    reference: row.reference,
    note: row.note,
    receivedBy: row.receivedBy,
    // A voided receipt settled nothing any more: its allocations are voided
    // with it, and reporting the whole settle amount as "unallocated" would
    // claim a customer credit that no longer exists.
    unallocated:
      row.status === 'VOIDED'
        ? '0'
        : decimalOf(row.settleAmount).minus(allocated).toString(),
    voidedAt: row.voidedAt === null ? null : row.voidedAt.toISOString(),
    voidedBy: row.voidedBy,
    voidReason: row.voidReason,
    allocations: row.allocations.map(toAllocationSnapshot),
  };
}

export class CustomerPaymentsService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(options: CustomerPaymentsServiceOptions) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.timeZone = options.timeZone;
    this.now = options.now ?? (() => new Date());
  }

  async create(
    message: SalesPaymentCreateMessage,
  ): Promise<SalesPaymentCreateResponse> {
    const key = message.idempotencyKey;
    let hash: string | null = null;
    if (key !== undefined) {
      hash = requestHash('POST', CREATE_SCOPE, {
        ...message,
        idempotencyKey: undefined,
      });
      const owned = await claim(this.prisma, {
        scope: CREATE_SCOPE,
        key,
        requestHash: hash,
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      });
      if (!owned) {
        const record = await readLive(this.prisma, CREATE_SCOPE, key);
        if (record === null) {
          return { ok: false, reason: 'request_in_progress' };
        }
        if (record.requestHash !== hash) {
          return { ok: false, reason: 'key_conflict' };
        }
        if (record.status === 'COMPLETED') {
          return salesPaymentCreateResponseSchema.parse(record.responseBody);
        }
        return { ok: false, reason: 'request_in_progress' };
      }
    }

    const response = await this.createPayment(message);

    if (key !== undefined && hash !== null) {
      if (response.ok) {
        await complete(this.prisma, {
          scope: CREATE_SCOPE,
          key,
          requestHash: hash,
          responseCode: 200,
          responseBody: response,
        });
      } else {
        // A refused request is not an answer: the key is released so the client
        // may correct the body and retry with it.
        await discard(this.prisma, CREATE_SCOPE, key);
      }
    }
    return response;
  }

  private async createPayment(
    message: SalesPaymentCreateMessage,
  ): Promise<SalesPaymentCreateResponse> {
    try {
      assertCurrency(message.tenderCurrency);
      assertCurrency(message.settleCurrency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }

    const baseCurrency = getMoneyConfiguration().baseCurrency;
    const tender = new Money(message.tenderAmount, message.tenderCurrency);
    if (!tender.amount.gt(0)) {
      return { ok: false, reason: 'invalid_amount' };
    }

    // `fxRate` is BASE per tender unit and is pinned to 1 for a BASE tender
    // (02-conventions.md): a rate on the base currency would double-count.
    let fxRate: string;
    if (message.tenderCurrency === baseCurrency) {
      if (message.fxRate !== undefined && !decimalOf(message.fxRate).eq(1)) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
      fxRate = '1';
    } else {
      if (message.fxRate === undefined) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
      fxRate = message.fxRate;
    }

    let settle: Money;
    if (message.settleAmount === undefined) {
      if (message.tenderCurrency !== message.settleCurrency) {
        // Different currencies settle a different amount by definition: only
        // the caller knows the agreed settle side.
        return { ok: false, reason: 'invalid_amount' };
      }
      settle = new Money(message.tenderAmount, message.settleCurrency);
    } else {
      settle = new Money(message.settleAmount, message.settleCurrency);
      if (
        message.tenderCurrency === message.settleCurrency &&
        !settle.amount.eq(tender.amount)
      ) {
        return { ok: false, reason: 'invalid_amount' };
      }
    }
    if (!settle.amount.gt(0)) {
      return { ok: false, reason: 'invalid_amount' };
    }

    const base = toBase(tender, fxRate, baseCurrency);

    const decision = await this.prisma.$transaction(async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: message.customerId },
        select: { id: true, name: true, status: true },
      });
      if (customer === null) {
        return { ok: false as const, reason: 'customer_not_found' as const };
      }
      if (customer.status !== 'ACTIVE') {
        return { ok: false as const, reason: 'customer_inactive' as const };
      }

      const targets =
        message.allocations === undefined
          ? await this.fifoAllocations(
              tx,
              message.customerId,
              message.settleCurrency,
              settle,
            )
          : await this.manualAllocations(
              tx,
              message.customerId,
              message.settleCurrency,
              settle,
              message.allocations,
            );
      if ('reason' in targets) {
        return { ok: false as const, reason: targets.reason };
      }

      const paymentDate =
        message.paymentDate === undefined
          ? businessDateOf(businessDate(this.timeZone, this.now()))
          : businessDateOf(message.paymentDate);
      const receiptNo = formatDocNo(
        'RCT',
        paymentDate.getUTCFullYear(),
        await nextDocNo(tx, 'RCT', paymentDate.getUTCFullYear()),
      );

      const payment = await tx.payment.create({
        data: {
          receiptNo,
          customerId: message.customerId,
          paymentDate,
          tenderCurrency: tender.currency,
          tenderAmount: tender.amount.toString(),
          fxRate,
          baseAmount: base.amount.toString(),
          settleCurrency: settle.currency,
          settleAmount: settle.amount.toString(),
          method: message.method,
          ...(message.accountId === undefined
            ? {}
            : { accountId: message.accountId }),
          ...(message.reference === undefined
            ? {}
            : { reference: message.reference }),
          ...(message.note === undefined ? {} : { note: message.note }),
          receivedBy: message.actor.userId,
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
          allocations: {
            create: targets.map((target) => ({
              invoiceId: target.invoiceId,
              amount: target.amount.toString(),
            })),
          },
        },
        select: { id: true },
      });

      // Negative in the settle currency: the customer owes us less. The
      // baseAmount is the money that actually came in, signed the same way.
      const ledgerFxRate = base.amount
        .dividedBy(settle.amount)
        .toDecimalPlaces(6)
        .toString();
      await tx.customerLedgerEntry.create({
        data: {
          customerId: message.customerId,
          currency: settle.currency,
          amount: settle.amount.negated().toString(),
          fxRate: ledgerFxRate,
          baseAmount: base.amount.negated().toString(),
          entryType: 'PAYMENT',
          sourceType: 'Payment',
          sourceId: payment.id,
          businessDate: paymentDate,
          ...(message.note === undefined ? {} : { note: message.note }),
          createdBy: message.actor.userId,
          idempotencyKey: `PAY:${payment.id}`,
        },
      });

      for (const target of targets) {
        await recomputeInvoicePaid(tx, target.invoiceId, message.actor.userId);
      }

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_PAYMENT_RECEIVED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: this.now().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            paymentId: payment.id,
            customerId: customer.id,
            customerName: customer.name,
            tenderCurrency: tender.currency,
            tenderAmount: tender.amount.toString(),
            fxRate,
            baseAmount: base.amount.toString(),
            method: message.method,
            accountId: message.accountId ?? null,
            businessDate: isoDate(paymentDate),
          },
        }),
        { aggregateType: 'Payment', aggregateId: payment.id },
      );

      return { ok: true as const, paymentId: payment.id };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, payment: await this.snapshot(decision.paymentId) };
  }

  /**
   * Oldest due first in the settle currency (08-sales.md rule 3): only
   * CONFIRMED invoices with something outstanding, `dueDate` ascending with
   * undated ones last, then the invoice date and the id for a stable order.
   *
   * The candidate rows are locked BEFORE their outstanding is read, so two
   * concurrent receipts cannot both see `paidAmount` 0 and both allocate the
   * same 100. The lock is taken in ascending id order — every locker of an
   * invoice row in this service ascends, so no two of them deadlock.
   */
  private async fifoAllocations(
    tx: Prisma.TransactionClient,
    customerId: string,
    settleCurrency: string,
    settle: Money,
  ): Promise<AllocationTarget[] | { reason: AllocationReason }> {
    const locked = await tx.$queryRawUnsafe<
      Array<{
        id: string;
        due_date: string | null;
        invoice_date: string;
        total: string;
        paid_amount: string;
      }>
    >(
      `SELECT id::text              AS id,
              due_date::text        AS due_date,
              invoice_date::text    AS invoice_date,
              total::text           AS total,
              paid_amount::text     AS paid_amount
         FROM invoices
        WHERE customer_id = $1::uuid
          AND status = 'CONFIRMED'
          AND currency = $2
          AND payment_status <> 'PAID'
        ORDER BY id
          FOR UPDATE`,
      customerId,
      settleCurrency,
    );

    // Allocation order stays the design's: due date ascending with undated
    // ones last, then the invoice date, then the id — decided here over the
    // LOCKED rows, not over the lock order.
    const open = [...locked].sort((a, b) => {
      if (a.due_date === null && b.due_date !== null) return 1;
      if (b.due_date === null && a.due_date !== null) return -1;
      if (a.due_date !== b.due_date) {
        return (a.due_date ?? '') < (b.due_date ?? '') ? -1 : 1;
      }
      if (a.invoice_date !== b.invoice_date) {
        return a.invoice_date < b.invoice_date ? -1 : 1;
      }
      return a.id < b.id ? -1 : 1;
    });

    const targets: AllocationTarget[] = [];
    let remaining = settle.amount;
    for (const invoice of open) {
      const outstanding = decimalOf(invoice.total).minus(
        decimalOf(invoice.paid_amount),
      );
      if (!outstanding.gt(0)) {
        continue;
      }
      const amount = outstanding.lt(remaining) ? outstanding : remaining;
      targets.push({ invoiceId: invoice.id, amount });
      remaining = remaining.minus(amount);
      if (!remaining.gt(0)) {
        break;
      }
    }
    return targets;
  }

  /**
   * Manual allocation: every line is checked against the invoice it names.
   * A named invoice may still be `CONFIRMING`: confirmation is what makes the
   * debt (ADR-045 counts it as exposure and advances the order), and the
   * counter sale of rule 2 pays an invoice that inventory has not answered yet.
   * An automatic FIFO sweep stays CONFIRMED-only — it must not pick a debt
   * whose goods may still be refused.
   */
  private async manualAllocations(
    tx: Prisma.TransactionClient,
    customerId: string,
    settleCurrency: string,
    settle: Money,
    allocations: ReadonlyArray<{ invoiceId: string; amount: string }>,
  ): Promise<AllocationTarget[] | { reason: AllocationReason }> {
    const ids = allocations.map((allocation) => allocation.invoiceId);
    if (new Set(ids).size !== ids.length) {
      return { reason: 'invalid_allocation' };
    }
    // The named rows are locked in ascending id order BEFORE their
    // outstanding is read — the same concurrent-receipt race the FIFO path
    // closes.
    await tx.$queryRawUnsafe(
      'SELECT id FROM invoices WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      ids,
    );
    const rows = await tx.invoice.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        customerId: true,
        status: true,
        currency: true,
        total: true,
        paidAmount: true,
      },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const targets: AllocationTarget[] = [];
    let total = decimalOf(0);
    for (const allocation of allocations) {
      const invoice = byId.get(allocation.invoiceId);
      if (
        invoice === undefined ||
        (invoice.status !== 'CONFIRMED' && invoice.status !== 'CONFIRMING') ||
        invoice.customerId !== customerId ||
        invoice.currency !== settleCurrency
      ) {
        return { reason: 'invalid_allocation' };
      }
      const amount = decimalOf(allocation.amount);
      if (!amount.gt(0)) {
        return { reason: 'invalid_allocation' };
      }
      const outstanding = decimalOf(invoice.total).minus(
        decimalOf(invoice.paidAmount),
      );
      if (amount.gt(outstanding)) {
        return { reason: 'allocation_exceeds_outstanding' };
      }
      total = total.plus(amount);
      targets.push({ invoiceId: invoice.id, amount });
    }
    if (total.gt(settle.amount)) {
      return { reason: 'allocation_exceeds_payment' };
    }
    return targets;
  }

  async void(
    message: SalesPaymentVoidMessage,
  ): Promise<SalesPaymentVoidResponse> {
    const key = message.idempotencyKey;
    let hash: string | null = null;
    if (key !== undefined) {
      hash = requestHash('POST', VOID_SCOPE, {
        ...message,
        idempotencyKey: undefined,
      });
      const owned = await claim(this.prisma, {
        scope: VOID_SCOPE,
        key,
        requestHash: hash,
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      });
      if (!owned) {
        const record = await readLive(this.prisma, VOID_SCOPE, key);
        // The key's own states are answers of their own: a vanished or
        // unfinished record is not proof that the payment is voided, and a
        // different body under the same key is a conflict. Reporting either as
        // `already_voided` would tell the caller the opposite of the truth.
        if (record === null || record.status !== 'COMPLETED') {
          return { ok: false, reason: 'request_in_progress' };
        }
        if (record.requestHash !== hash) {
          return { ok: false, reason: 'key_conflict' };
        }
        return salesPaymentVoidResponseSchema.parse(record.responseBody);
      }
    }

    const decision = await this.voidPayment(message);
    const response: SalesPaymentVoidResponse = decision.ok
      ? { ok: true, payment: await this.snapshot(message.paymentId) }
      : decision;

    if (key !== undefined && hash !== null) {
      if (response.ok) {
        await complete(this.prisma, {
          scope: VOID_SCOPE,
          key,
          requestHash: hash,
          responseCode: 200,
          responseBody: response,
        });
      } else {
        await discard(this.prisma, VOID_SCOPE, key);
      }
    }
    return response;
  }

  private async voidPayment(
    message: SalesPaymentVoidMessage,
  ): Promise<
    | { ok: false; reason: 'not_found' | 'already_voided' }
    | { ok: true }
  > {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id FROM payments WHERE id = $1::uuid FOR UPDATE',
        message.paymentId,
      );
      if (locked.length === 0) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: message.paymentId },
        include: { allocations: true },
      });
      if (payment.status === 'VOIDED') {
        return { ok: false as const, reason: 'already_voided' as const };
      }

      const original = await tx.customerLedgerEntry.findFirst({
        where: {
          sourceType: 'Payment',
          sourceId: payment.id,
          entryType: 'PAYMENT',
        },
        orderBy: { occurredAt: 'asc' },
        select: { id: true, fxRate: true },
      });
      const ledgerFxRate =
        original === null
          ? decimalOf(payment.baseAmount)
              .dividedBy(decimalOf(payment.settleAmount))
              .toDecimalPlaces(6)
              .toString()
          : original.fxRate.toString();

      // Reversing entry: the receipt's sign flipped, pointing at the original.
      await tx.customerLedgerEntry.create({
        data: {
          customerId: payment.customerId,
          currency: payment.settleCurrency,
          amount: payment.settleAmount.toString(),
          fxRate: ledgerFxRate,
          baseAmount: payment.baseAmount.toString(),
          entryType: 'PAYMENT_VOID',
          sourceType: 'Payment',
          sourceId: payment.id,
          ...(original === null ? {} : { reversalOfId: original.id }),
          businessDate: businessDateOf(businessDate(this.timeZone, this.now())),
          ...(message.reason === undefined ? {} : { note: message.reason }),
          createdBy: message.actor.userId,
          idempotencyKey: `PAYVOID:${payment.id}`,
        },
      });

      await tx.paymentAllocation.updateMany({
        where: { paymentId: payment.id, voidedAt: null },
        data: { voidedAt: new Date() },
      });

      const invoiceIds = [
        ...new Set(payment.allocations.map((allocation) => allocation.invoiceId)),
      ];
      for (const invoiceId of invoiceIds) {
        await recomputeInvoicePaid(tx, invoiceId, message.actor.userId);
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidedBy: message.actor.userId,
          ...(message.reason === undefined ? {} : { voidReason: message.reason }),
          updatedBy: message.actor.userId,
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_PAYMENT_VOIDED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: this.now().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: { paymentId: payment.id },
        }),
        { aggregateType: 'Payment', aggregateId: payment.id },
      );

      return { ok: true as const };
    });
  }

  async get(message: SalesPaymentGetMessage): Promise<SalesPaymentGetResponse> {
    const payment = await this.prisma.payment.findFirst({
      where: {
        id: message.paymentId,
        ...(message.customerId === undefined
          ? {}
          : { customerId: message.customerId }),
      },
      include: PAYMENT_INCLUDE,
    });
    if (payment === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, payment: toSnapshot(payment) };
  }

  async list(
    message: SalesPaymentsListMessage,
  ): Promise<SalesPaymentsListResponse> {
    const where: Prisma.PaymentWhereInput = {
      ...(message.customerId === undefined
        ? {}
        : { customerId: message.customerId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            paymentDate: {
              ...(message.from === undefined
                ? {}
                : { gte: businessDateOf(message.from) }),
              ...(message.to === undefined
                ? {}
                : { lte: businessDateOf(message.to) }),
            },
          }),
    };

    const [payments, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        include: PAYMENT_INCLUDE,
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.payment.count({ where }),
    ]);

    return {
      ok: true,
      payments: payments.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  private async snapshot(paymentId: string): Promise<SalesPaymentSnapshot> {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: PAYMENT_INCLUDE,
    });
    return toSnapshot(payment);
  }
}

type AllocationTarget = { invoiceId: string; amount: ReturnType<typeof decimalOf> };

type AllocationReason =
  | 'invalid_allocation'
  | 'allocation_exceeds_outstanding'
  | 'allocation_exceeds_payment';
