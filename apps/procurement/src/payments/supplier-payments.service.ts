import {
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  makeEventEnvelope,
  newEventId,
  type SupplierPaymentAllocationSnapshot,
  type SupplierPaymentCreateMessage,
  type SupplierPaymentCreateResponse,
  type SupplierPaymentGetMessage,
  type SupplierPaymentGetResponse,
  type SupplierPaymentSnapshot,
  type SupplierPaymentVoidMessage,
  type SupplierPaymentVoidResponse,
  type SupplierPaymentsListMessage,
  type SupplierPaymentsListResponse,
  supplierPaymentCreateResponseSchema,
} from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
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

/**
 * Supplier payments and allocation (M2.9, docs/design/06-procurement.md and
 * flow 4 of 13-flows.md).
 *
 * A payment has two sides (02-conventions.md §3): the tender — what was
 * actually handed over, in its own currency with `fxRate` = BASE per tender
 * unit — and the settle side, the debt it settles. Allocations only ever
 * touch invoices in the settle currency, and what no invoice absorbs stays a
 * credit in our favour at the supplier (rule 1).
 *
 * One transaction writes everything: the payment, its allocations, the
 * NEGATIVE `PAYMENT` ledger entry in the settle currency, the invoices'
 * cached `paidAmount`/`paymentStatus` and `procurement.supplier-payment
 * .recorded.v1`. Voiding reverses the entry (`PAYMENT_VOID`), voids the
 * allocations, recomputes the invoices and publishes `.voided.v1`.
 *
 * `idempotencyKey` rides the shared `idempotency_keys` table (the M0.6 one,
 * the same store the HTTP interceptor uses): the first request claims the key,
 * a repeat with the same body replays the stored answer, and a repeat with a
 * different body is `key_conflict`.
 */

export interface SupplierPaymentsServiceOptions {
  prisma: PrismaService;
  outbox: OutboxService;
}

export const PAYMENT_INCLUDE = {
  allocations: {
    where: { voidedAt: null },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.SupplierPaymentInclude;

type PaymentWithAllocations = Prisma.SupplierPaymentGetPayload<{
  include: typeof PAYMENT_INCLUDE;
}>;

/** The idempotency scope of `procurement.payments.create`. */
const CREATE_SCOPE = 'procurement.payments.create';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function todayBusinessDate(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

/** Where a request's money must land (base or secondary only). */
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
): SupplierPaymentAllocationSnapshot {
  return {
    allocationId: row.id,
    invoiceId: row.invoiceId,
    amount: row.amount.toString(),
  };
}

function toSnapshot(row: PaymentWithAllocations): SupplierPaymentSnapshot {
  const allocated = row.allocations.reduce(
    (sum, allocation) => sum.plus(decimalOf(allocation.amount)),
    decimalOf(0),
  );
  return {
    paymentId: row.id,
    docNo: row.docNo,
    supplierId: row.supplierId,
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
    // A voided payment settled nothing any more: its allocations are voided
    // with it, and reporting the whole settle amount as "unallocated" would
    // claim a supplier credit that no longer exists.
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

export class SupplierPaymentsService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;

  constructor(options: SupplierPaymentsServiceOptions) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
  }

  async create(
    message: SupplierPaymentCreateMessage,
  ): Promise<SupplierPaymentCreateResponse> {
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
          return supplierPaymentCreateResponseSchema.parse(record.responseBody);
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
    message: SupplierPaymentCreateMessage,
  ): Promise<SupplierPaymentCreateResponse> {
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
      const supplier = await tx.supplier.findUnique({
        where: { id: message.supplierId },
        select: { id: true, name: true },
      });
      if (supplier === null) {
        return { ok: false as const, reason: 'supplier_not_found' as const };
      }

      const targets =
        message.allocations === undefined
          ? await this.fifoAllocations(
              tx,
              message.supplierId,
              message.settleCurrency,
              settle,
            )
          : await this.manualAllocations(
              tx,
              message.supplierId,
              message.settleCurrency,
              settle,
              message.allocations,
            );
      if ('reason' in targets) {
        return { ok: false as const, reason: targets.reason };
      }

      const paymentDate = businessDateOf(message.paymentDate);
      const docNo = formatDocNo(
        'SPY',
        paymentDate.getUTCFullYear(),
        await nextDocNo(tx, 'SPY', paymentDate.getUTCFullYear()),
      );

      const payment = await tx.supplierPayment.create({
        data: {
          docNo,
          supplierId: message.supplierId,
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
          createdBy: message.actor.userId,
          allocations: {
            create: targets.map((target) => ({
              invoiceId: target.invoiceId,
              amount: target.amount.toString(),
            })),
          },
        },
        select: { id: true },
      });

      // Negative in the settle currency: we owe the supplier less. The
      // baseAmount is the money that actually left, signed the same way.
      const ledgerFxRate = base.amount
        .dividedBy(settle.amount)
        .toDecimalPlaces(6)
        .toString();
      await tx.supplierLedgerEntry.create({
        data: {
          supplierId: message.supplierId,
          currency: settle.currency,
          amount: settle.amount.negated().toString(),
          fxRate: ledgerFxRate,
          baseAmount: base.amount.negated().toString(),
          entryType: 'PAYMENT',
          sourceType: 'SupplierPayment',
          sourceId: payment.id,
          businessDate: paymentDate,
          ...(message.note === undefined ? {} : { note: message.note }),
          createdBy: message.actor.userId,
          idempotencyKey: `PAY:${payment.id}`,
        },
      });

      for (const target of targets) {
        await this.recomputeInvoice(tx, target.invoiceId, message.actor.userId);
      }

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
          version: 1,
          producer: 'procurement',
          occurredAt: new Date().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            paymentId: payment.id,
            supplierId: supplier.id,
            supplierName: supplier.name,
            tenderCurrency: tender.currency,
            tenderAmount: tender.amount.toString(),
            fxRate,
            baseAmount: base.amount.toString(),
            method: message.method,
            accountId: message.accountId ?? null,
            businessDate: message.paymentDate,
          },
        }),
        { aggregateType: 'SupplierPayment', aggregateId: payment.id },
      );

      return { ok: true as const, paymentId: payment.id };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, payment: await this.snapshot(decision.paymentId) };
  }

  /**
   * Oldest due first (06-procurement.md rule 1): only CONFIRMED invoices in the
   * settle currency with something outstanding, `dueDate` ascending with
   * undated ones last, then the invoice date and the id for a stable order.
   */
  private async fifoAllocations(
    tx: Prisma.TransactionClient,
    supplierId: string,
    settleCurrency: string,
    settle: Money,
  ): Promise<AllocationTarget[] | { reason: 'invalid_allocation' }> {
    // The candidate rows are locked BEFORE their outstanding is read (the
    // engine's rule 4, applied to the ledger's own home): two concurrent
    // payments must not both see paidAmount 0 and both allocate the same
    // 100. The lock itself is taken in ascending id order — every locker of
    // an invoice row in this service ascends, so no two of them deadlock.
    // Decimals travel as text; dates as YYYY-MM-DD strings.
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
         FROM purchase_invoices
        WHERE supplier_id = $1::uuid
          AND status = 'CONFIRMED'
          AND currency = $2
          AND payment_status <> 'PAID'
        ORDER BY id
          FOR UPDATE`,
      supplierId,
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

  /** Manual allocation: every line is checked against the invoice it names. */
  private async manualAllocations(
    tx: Prisma.TransactionClient,
    supplierId: string,
    settleCurrency: string,
    settle: Money,
    allocations: ReadonlyArray<{ invoiceId: string; amount: string }>,
  ): Promise<AllocationTarget[] | { reason: ManualAllocationReason }> {
    const ids = allocations.map((allocation) => allocation.invoiceId);
    if (new Set(ids).size !== ids.length) {
      return { reason: 'invalid_allocation' };
    }
    // The named rows are locked in ascending id order BEFORE their
    // outstanding is read — the same concurrent-payment race the FIFO path
    // closes (two payments must not both fit their share of one invoice).
    // The read below runs after the lock is held, so it sees every
    // allocation a waited-out competitor committed.
    await tx.$queryRawUnsafe(
      'SELECT id FROM purchase_invoices WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      ids,
    );
    const rows = await tx.purchaseInvoice.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        supplierId: true,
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
        invoice.status !== 'CONFIRMED' ||
        invoice.supplierId !== supplierId ||
        invoice.currency !== settleCurrency
      ) {
        return { reason: 'invalid_allocation' };
      }
      const amount = decimalOf(allocation.amount);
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
    message: SupplierPaymentVoidMessage,
  ): Promise<SupplierPaymentVoidResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id FROM supplier_payments WHERE id = $1::uuid FOR UPDATE',
        message.paymentId,
      );
      if (locked.length === 0) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const payment = await tx.supplierPayment.findUniqueOrThrow({
        where: { id: message.paymentId },
        include: { allocations: true },
      });
      if (payment.status === 'VOIDED') {
        return { ok: false as const, reason: 'already_voided' as const };
      }

      const original = await tx.supplierLedgerEntry.findFirst({
        where: {
          sourceType: 'SupplierPayment',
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

      // Reversing entry: the payment's sign flipped, pointing at the original.
      await tx.supplierLedgerEntry.create({
        data: {
          supplierId: payment.supplierId,
          currency: payment.settleCurrency,
          amount: payment.settleAmount.toString(),
          fxRate: ledgerFxRate,
          baseAmount: payment.baseAmount.toString(),
          entryType: 'PAYMENT_VOID',
          sourceType: 'SupplierPayment',
          sourceId: payment.id,
          ...(original === null ? {} : { reversalOfId: original.id }),
          businessDate: todayBusinessDate(),
          ...(message.reason === undefined ? {} : { note: message.reason }),
          createdBy: message.actor.userId,
          idempotencyKey: `PAYVOID:${payment.id}`,
        },
      });

      await tx.supplierPaymentAllocation.updateMany({
        where: { paymentId: payment.id, voidedAt: null },
        data: { voidedAt: new Date() },
      });

      const invoiceIds = [
        ...new Set(payment.allocations.map((allocation) => allocation.invoiceId)),
      ];
      for (const invoiceId of invoiceIds) {
        await this.recomputeInvoice(tx, invoiceId, message.actor.userId);
      }

      await tx.supplierPayment.update({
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
          type: PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
          version: 1,
          producer: 'procurement',
          occurredAt: new Date().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: { paymentId: payment.id },
        }),
        { aggregateType: 'SupplierPayment', aggregateId: payment.id },
      );

      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, payment: await this.snapshot(message.paymentId) };
  }

  async get(
    message: SupplierPaymentGetMessage,
  ): Promise<SupplierPaymentGetResponse> {
    const payment = await this.prisma.supplierPayment.findUnique({
      where: { id: message.paymentId },
      include: PAYMENT_INCLUDE,
    });
    if (payment === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, payment: toSnapshot(payment) };
  }

  async list(
    message: SupplierPaymentsListMessage,
  ): Promise<SupplierPaymentsListResponse> {
    const where: Prisma.SupplierPaymentWhereInput = {
      ...(message.supplierId === undefined
        ? {}
        : { supplierId: message.supplierId }),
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
      this.prisma.supplierPayment.findMany({
        where,
        include: PAYMENT_INCLUDE,
        orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.supplierPayment.count({ where }),
    ]);

    return {
      ok: true,
      payments: payments.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /**
   * `paidAmount` and `paymentStatus` are the cached sum of the invoice's
   * ACTIVE allocations (06-procurement.md rule 4), recomputed from the rows
   * rather than incremented, so a void is the same code path as a payment.
   */
  private async recomputeInvoice(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    actorId: string,
  ): Promise<void> {
    // The invoice row is the serialization point of the whole allocation
    // rule: a concurrent create or void holds it from its own targets/lock
    // until its recompute commits, so this aggregate always sees the full
    // allocation picture — a read-then-write without the lock could lose the
    // competitor's uncommitted allocation.
    await tx.$queryRawUnsafe(
      'SELECT id FROM purchase_invoices WHERE id = $1::uuid FOR UPDATE',
      invoiceId,
    );
    const invoice = await tx.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: { total: true },
    });
    if (invoice === null) {
      return;
    }
    const active = await tx.supplierPaymentAllocation.aggregate({
      where: { invoiceId, voidedAt: null },
      _sum: { amount: true },
    });
    const paid = decimalOf(active._sum.amount ?? 0);
    const paymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' = paid.gt(0)
      ? paid.gte(decimalOf(invoice.total))
        ? 'PAID'
        : 'PARTIAL'
      : 'UNPAID';
    await tx.purchaseInvoice.update({
      where: { id: invoiceId },
      data: {
        paidAmount: paid.toString(),
        paymentStatus,
        updatedBy: actorId,
      },
    });
  }

  private async snapshot(paymentId: string): Promise<SupplierPaymentSnapshot> {
    const payment = await this.prisma.supplierPayment.findUniqueOrThrow({
      where: { id: paymentId },
      include: PAYMENT_INCLUDE,
    });
    return toSnapshot(payment);
  }
}

type AllocationTarget = { invoiceId: string; amount: ReturnType<typeof decimalOf> };

type ManualAllocationReason =
  | 'invalid_allocation'
  | 'allocation_exceeds_outstanding'
  | 'allocation_exceeds_payment';
