import {
  SALES_RETURN_CONFIRMED_EVENT,
  salesReturnCreateResponseSchema,
  makeEventEnvelope,
  newEventId,
  type SalesReturnCreateMessage,
  type SalesReturnCreateResponse,
  type SalesReturnGetMessage,
  type SalesReturnGetResponse,
  type SalesReturnsListMessage,
  type SalesReturnsListResponse,
  type SalesReturnSnapshot,
} from '@bkdash/contracts';
import { businessDate, formatDocNo, nextDocNo } from '@bkdash/common';
import {
  claim,
  complete,
  discard,
  readLive,
  requestHash,
} from '@bkdash/idempotency';
import { decimalOf } from '@bkdash/money';
import type { OutboxService } from '@bkdash/outbox';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordStatus } from '../audit/status-history.js';

type ReturnRow = Prisma.SalesReturnGetPayload<{
  include: { lines: true };
}>;

/** `sales.returns.create` — one key per return document. */
const CREATE_SCOPE = 'sales.returns.create';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Returns of docs/design/08-sales.md (`sales_returns`, `sales_return_lines`,
 * rule 5) and M4.9:
 *
 * - a return is confirmed in the request that writes it: there is no draft to
 *   reconcile later, and the customer's credit must exist the moment the goods
 *   come back;
 * - every line names an invoice line and a quantity no larger than what that
 *   line still has to give (`quantity - returnedQty`); the invoice itself must
 *   be `CONFIRMED`, because a cancelled or rejected invoice is no sale to
 *   return against;
 * - the credit is one `RETURN_CREDIT` entry in the **invoice currency**, for
 *   `-total`, dated the return's own business date. The invoice is not
 *   rewritten: its debt stands and the credit is what reduces the balance;
 * - `returnedQty` moves on the invoice line, so the next return sees what this
 *   one took;
 * - `RESTOCK` lines go back to stock through `sales.return.confirmed` and the
 *   inventory handler; a return whose lines are all `SCRAP` needs no inventory
 *   answer, so its `inventoryStatus` is `NOT_REQUIRED`. Restocking at the
 *   invoice line's cost keeps the goods' value where it was when they left.
 */
export class ReturnService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly timeZone: string;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: PrismaService;
    outbox: OutboxService;
    /** `FACTORY_TIMEZONE`: the calendar a default return date comes from. */
    timeZone: string;
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.outbox = deps.outbox;
    this.timeZone = deps.timeZone;
    this.now = deps.now ?? (() => new Date());
  }

  async create(
    message: SalesReturnCreateMessage,
  ): Promise<SalesReturnCreateResponse> {
    const key = message.idempotencyKey;
    const hash = requestHash('POST', CREATE_SCOPE, {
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
      if (record === null || record.status !== 'COMPLETED') {
        return { ok: false, reason: 'request_in_progress' };
      }
      if (record.requestHash !== hash) {
        return { ok: false, reason: 'key_conflict' };
      }
      return salesReturnCreateResponseSchema.parse(record.responseBody);
    }

    let response: SalesReturnCreateResponse;
    try {
      response = await this.confirmReturn(message);
    } catch (error) {
      // A transport or programming failure is not an answer: release the key
      // so the same request may be retried.
      await discard(this.prisma, CREATE_SCOPE, key);
      throw error;
    }
    if (response.ok) {
      await complete(this.prisma, {
        scope: CREATE_SCOPE,
        key,
        requestHash: hash,
        responseBody: response,
        responseCode: 200,
      });
    } else {
      await discard(this.prisma, CREATE_SCOPE, key);
    }
    return response;
  }

  /**
   * A return by id (M4.11's screen reads back what it just created). With a
   * `customerId` the lookup is scoped, exactly like an invoice's: a foreign
   * return is `not_found` rather than a forbidden one, so the answer never
   * confirms that a document exists.
   */
  async get(message: SalesReturnGetMessage): Promise<SalesReturnGetResponse> {
    const row = await this.prisma.salesReturn.findFirst({
      where: {
        id: message.returnId,
        ...(message.customerId === undefined
          ? {}
          : { customerId: message.customerId }),
      },
      include: { lines: { orderBy: { id: 'asc' } } },
    });
    if (row === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, salesReturn: toReturnSnapshot(row) };
  }

  /** Newest first, the same order an invoice list takes (`returnDate`, then
   * the number, which is chronological inside a year). */
  async list(
    message: SalesReturnsListMessage,
  ): Promise<SalesReturnsListResponse> {
    const where: Prisma.SalesReturnWhereInput = {
      ...(message.customerId === undefined
        ? {}
        : { customerId: message.customerId }),
      ...(message.invoiceId === undefined
        ? {}
        : { invoiceId: message.invoiceId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.inventoryStatus === undefined
        ? {}
        : { inventoryStatus: message.inventoryStatus }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            returnDate: {
              ...(message.from === undefined
                ? {}
                : { gte: businessDateOf(message.from) }),
              ...(message.to === undefined
                ? {}
                : { lte: businessDateOf(message.to) }),
            },
          }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.salesReturn.findMany({
        where,
        include: { lines: { orderBy: { id: 'asc' } } },
        orderBy: [{ returnDate: 'desc' }, { returnNo: 'desc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.salesReturn.count({ where }),
    ]);
    return {
      ok: true,
      returns: rows.map(toReturnSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  private async confirmReturn(
    message: SalesReturnCreateMessage,
  ): Promise<SalesReturnCreateResponse> {
    if (message.lines.length === 0) {
      return { ok: false, reason: 'empty_return' };
    }

    return this.prisma.$transaction(async (tx) => {
      // The invoice row first, the same first lock as the cancellation's, so a
      // return and a cancellation of one invoice cannot interleave.
      const locked = await tx.$queryRawUnsafe<Array<{ status: string }>>(
        'SELECT status FROM invoices WHERE id = $1::uuid FOR UPDATE',
        message.invoiceId,
      );
      if (locked[0] === undefined) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked[0].status !== 'CONFIRMED') {
        return {
          ok: false as const,
          reason: 'invoice_not_confirmed' as const,
        };
      }

      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: message.invoiceId },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      });
      const lineOf = new Map(invoice.lines.map((line) => [line.id, line]));

      const seen = new Set<string>();
      const picked: Array<{
        line: (typeof invoice.lines)[number];
        quantity: string;
        lineTotal: string;
        condition: 'RESTOCK' | 'SCRAP';
      }> = [];
      for (const input of message.lines) {
        if (seen.has(input.invoiceLineId)) {
          return { ok: false as const, reason: 'duplicate_line' as const };
        }
        seen.add(input.invoiceLineId);
        const line = lineOf.get(input.invoiceLineId);
        if (line === undefined) {
          return { ok: false as const, reason: 'unknown_line' as const };
        }
        const left = decimalOf(line.quantity.toString()).minus(
          decimalOf(line.returnedQty.toString()),
        );
        const quantity = decimalOf(input.quantity);
        if (quantity.gt(left)) {
          return {
            ok: false as const,
            reason: 'exceeds_sold_quantity' as const,
          };
        }
        if (input.condition === 'RESTOCK' && line.unitCostBase === null) {
          // Without the cost inventory reported at confirmation, a restock
          // could only guess the value it puts back in the ledger.
          return { ok: false as const, reason: 'missing_cost' as const };
        }
        picked.push({
          line,
          quantity: quantity.toString(),
          lineTotal: decimalOf(line.unitPrice.toString())
            .times(quantity)
            .toDecimalPlaces(2)
            .toString(),
          condition: input.condition,
        });
      }

      const total = picked
        .reduce((sum, entry) => sum.plus(decimalOf(entry.lineTotal)), decimalOf(0))
        .toDecimalPlaces(2);
      const totalBase = total
        .times(decimalOf(invoice.fxRate.toString()))
        .toDecimalPlaces(2);

      const returnDate = businessDateOf(
        message.returnDate ?? businessDate(this.timeZone, this.now()),
      );
      const confirmedAt = this.now();
      const needsStock = picked.some(
        (entry) => entry.condition === 'RESTOCK',
      );

      const year = returnDate.getUTCFullYear();
      const returnNo = formatDocNo(
        'RET',
        year,
        await nextDocNo(tx, 'RET', year),
      );
      const created = await tx.salesReturn.create({
        data: {
          returnNo,
          invoiceId: invoice.id,
          customerId: invoice.customerId,
          status: 'CONFIRMED',
          inventoryStatus: needsStock ? 'PENDING' : 'NOT_REQUIRED',
          reason: message.reason,
          returnDate,
          currency: invoice.currency,
          fxRate: invoice.fxRate.toString(),
          total: total.toString(),
          totalBase: totalBase.toString(),
          confirmedAt,
          confirmedBy: message.actor.userId,
          createdBy: message.actor.userId,
          updatedBy: message.actor.userId,
          lines: {
            create: picked.map((entry) => ({
              invoiceLineId: entry.line.id,
              itemId: entry.line.itemId,
              itemSku: entry.line.itemSku,
              itemName: entry.line.itemName,
              quantity: entry.quantity,
              unitPrice: entry.line.unitPrice.toString(),
              lineTotal: entry.lineTotal,
              condition: entry.condition,
            })),
          },
        },
        include: { lines: true },
      });

      for (const entry of picked) {
        await tx.$executeRawUnsafe(
          `UPDATE invoice_lines
              SET returned_qty = returned_qty + $2::numeric
            WHERE id = $1::uuid`,
          entry.line.id,
          entry.quantity,
        );
      }

      // The credit: negative, because the customer owes us less (rule 7).
      await tx.customerLedgerEntry.create({
        data: {
          customerId: invoice.customerId,
          currency: invoice.currency,
          amount: total.negated().toString(),
          fxRate: invoice.fxRate.toString(),
          baseAmount: totalBase.negated().toString(),
          entryType: 'RETURN_CREDIT',
          sourceType: 'SALES_RETURN',
          sourceId: created.id,
          businessDate: returnDate,
          occurredAt: confirmedAt,
          createdBy: message.actor.userId,
          idempotencyKey: `SALES_RETURN:${created.id}:CREDIT`,
        },
      });

      await recordStatus(tx, {
        entityType: 'SalesReturn',
        entityId: created.id,
        fromStatus: null,
        toStatus: 'CONFIRMED',
        actorId: message.actor.userId,
      });

      const costOfLine = new Map(
        invoice.lines.map((line) => [
          line.id,
          line.unitCostBase?.toString() ?? null,
        ]),
      );
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_RETURN_CONFIRMED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: confirmedAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            returnId: created.id,
            returnNo: created.returnNo,
            invoiceId: invoice.id,
            customerId: invoice.customerId,
            currency: invoice.currency,
            businessDate: returnDate.toISOString().slice(0, 10),
            totalBase: totalBase.toString(),
            lines: created.lines.map((line) => ({
              lineId: line.id,
              invoiceLineId: line.invoiceLineId,
              itemId: line.itemId,
              quantity: line.quantity.toString(),
              condition: line.condition,
              unitCostBase: costOfLine.get(line.invoiceLineId) ?? null,
            })),
          },
        }),
        { aggregateType: 'SalesReturn', aggregateId: created.id },
      );

      const stored = await tx.salesReturn.findUniqueOrThrow({
        where: { id: created.id },
        include: { lines: { orderBy: { id: 'asc' } } },
      });
      return { ok: true as const, salesReturn: toReturnSnapshot(stored) };
    });
  }
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function toReturnSnapshot(row: ReturnRow): SalesReturnSnapshot {
  return {
    returnId: row.id,
    returnNo: row.returnNo,
    invoiceId: row.invoiceId,
    customerId: row.customerId,
    status: row.status,
    inventoryStatus: row.inventoryStatus,
    reason: row.reason,
    returnDate: row.returnDate.toISOString().slice(0, 10),
    currency: row.currency,
    fxRate: row.fxRate.toString(),
    total: row.total.toString(),
    totalBase: row.totalBase.toString(),
    version: row.version,
    lines: row.lines.map((line) => ({
      lineId: line.id,
      invoiceLineId: line.invoiceLineId,
      itemId: line.itemId,
      itemSku: line.itemSku,
      itemName: line.itemName,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toString(),
      lineTotal: line.lineTotal.toString(),
      condition: line.condition,
    })),
  };
}
