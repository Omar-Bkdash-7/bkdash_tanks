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
  type SalesReturnConfirmedData,
  type SalesReturnRetryMessage,
  type SalesReturnRetryResponse,
  type SalesReturnSnapshot,
  type SalesReturnsMonitorMessage,
  type SalesReturnsMonitorResponse,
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
 *   invoice line's cost keeps the goods' value where it was when they left;
 * - a return whose restock inventory refused stays `CONFIRMED` with
 *   `inventoryStatus = FAILED` (the credit is real either way), and `retry`
 *   republishes that confirmation under a new event id. Nothing in the
 *   document changes: the movement key, not the event id, is what keeps the
 *   replay from moving the goods twice (M4.9.1);
 * - a return stuck at `PENDING` — no answer arrived at all — is the monitor's
 *   concern (M4.9.3), not the retry's: nobody refused it, the reply was lost.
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

  /**
   * M4.9.1: republish the confirmation of a return whose restock FAILED — the
   * procurement retry (M2.8), on a return. The row lock makes two retries one
   * after the other; the first moves the status to PENDING, so the second sees
   * something that is not FAILED and answers `not_failed` instead of
   * publishing a third event.
   */
  async retry(
    message: SalesReturnRetryMessage,
  ): Promise<SalesReturnRetryResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id FROM sales_returns WHERE id = $1::uuid FOR UPDATE',
        message.returnId,
      );
      if (locked[0] === undefined) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      const row = await tx.salesReturn.findUniqueOrThrow({
        where: { id: message.returnId },
        include: { lines: { orderBy: { id: 'asc' } } },
      });
      if (row.status !== 'CONFIRMED' || row.inventoryStatus !== 'FAILED') {
        return { ok: false as const, reason: 'not_failed' as const };
      }
      if (!row.lines.some((line) => line.condition === 'RESTOCK')) {
        // Nothing went to stock, so there is nothing to ask for again; saying
        // so is better than publishing an event the consumer would ignore.
        return { ok: false as const, reason: 'nothing_to_restock' as const };
      }

      const costOfLine = await costOfInvoiceLines(tx, row);
      await tx.salesReturn.update({
        where: { id: row.id },
        data: {
          inventoryStatus: 'PENDING',
          updatedBy: message.actor.userId,
        },
      });
      // The document did not change stage — it is still the return it was — so
      // the history records a republish, not a transition.
      await recordStatus(tx, {
        entityType: 'SalesReturn',
        entityId: row.id,
        fromStatus: 'CONFIRMED',
        toStatus: 'CONFIRMED',
        actorId: message.actor.userId,
        reason: `retry: republished ${SALES_RETURN_CONFIRMED_EVENT}`,
      });
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: SALES_RETURN_CONFIRMED_EVENT,
          version: 1,
          producer: 'sales',
          occurredAt: this.now().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: returnConfirmedData(row, costOfLine),
        }),
        { aggregateType: 'SalesReturn', aggregateId: row.id },
      );
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, salesReturn: await this.snapshot(message.returnId) };
  }

  /**
   * M4.9.3: republish every return left `PENDING` past the window, oldest
   * first — `sales.invoices.monitor` for the restock.
   *
   * The cutoff is measured from the last `CONFIRMED → CONFIRMED` history row
   * (a retry or an earlier monitor run) and falls back to `confirmedAt`. That
   * row is written by every republish, so it is also the throttle: a return
   * the monitor just asked about is not asked again until the window passes.
   */
  async monitor(
    message: SalesReturnsMonitorMessage,
  ): Promise<SalesReturnsMonitorResponse> {
    const cutoff = new Date(
      this.now().getTime() - message.olderThanMinutes * 60_000,
    );
    return this.prisma.$transaction(async (tx) => {
      const stuck = await tx.$queryRawUnsafe<
        Array<{ id: string; return_no: string }>
      >(
        `SELECT r.id, r.return_no
           FROM sales_returns r
          WHERE r.status = 'CONFIRMED'
            AND r.inventory_status = 'PENDING'
            AND COALESCE(
                  (SELECT MAX(sh.created_at)
                     FROM status_history sh
                    WHERE sh.entity_type = 'SalesReturn'
                      AND sh.entity_id = r.id
                      AND sh.from_status = 'CONFIRMED'
                      AND sh.to_status = 'CONFIRMED'),
                  r.confirmed_at,
                  r.updated_at
                ) < $1::timestamptz
          ORDER BY COALESCE(r.confirmed_at, r.updated_at) ASC, r.id
          LIMIT $2`,
        cutoff.toISOString(),
        message.limit,
      );

      const republished: SalesReturnsMonitorResponse['republished'] = [];
      for (const row of stuck) {
        const current = await tx.salesReturn.findUnique({
          where: { id: row.id },
          include: { lines: { orderBy: { id: 'asc' } } },
        });
        if (
          current === null ||
          current.status !== 'CONFIRMED' ||
          current.inventoryStatus !== 'PENDING'
        ) {
          continue; // Answered (or retried) since the scan read it.
        }

        const eventId = newEventId();
        const costOfLine = await costOfInvoiceLines(tx, current);
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            id: eventId,
            type: SALES_RETURN_CONFIRMED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: this.now().toISOString(),
            correlationId: newEventId(),
            actor: {},
            data: returnConfirmedData(current, costOfLine),
          }),
          { aggregateType: 'SalesReturn', aggregateId: current.id },
        );
        // Also the throttle: the next run measures from this row.
        await recordStatus(tx, {
          entityType: 'SalesReturn',
          entityId: current.id,
          fromStatus: 'CONFIRMED',
          toStatus: 'CONFIRMED',
          actorId: null,
          reason: `monitor: republished ${SALES_RETURN_CONFIRMED_EVENT} (event ${eventId})`,
        });
        republished.push({
          returnId: current.id,
          returnNo: current.returnNo,
        });
      }

      return {
        ok: true as const,
        cutoff: cutoff.toISOString(),
        examined: stuck.length,
        republished,
      };
    });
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
          data: returnConfirmedData(created, costOfLine),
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

  private async snapshot(returnId: string): Promise<SalesReturnSnapshot> {
    const row = await this.prisma.salesReturn.findUniqueOrThrow({
      where: { id: returnId },
      include: { lines: { orderBy: { id: 'asc' } } },
    });
    return toReturnSnapshot(row);
  }
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

/** The confirmation payload, shared by the confirmation and the M4.9.1 retry.
 * The costs live on the invoice lines, so a republished event reads them back
 * instead of inventing them. */
function returnConfirmedData(
  row: ReturnRow,
  costOfLine: ReadonlyMap<string, string | null>,
): SalesReturnConfirmedData {
  return {
    returnId: row.id,
    returnNo: row.returnNo,
    invoiceId: row.invoiceId,
    customerId: row.customerId,
    currency: row.currency,
    businessDate: row.returnDate.toISOString().slice(0, 10),
    totalBase: row.totalBase.toString(),
    lines: row.lines.map((line) => ({
      lineId: line.id,
      invoiceLineId: line.invoiceLineId,
      itemId: line.itemId,
      quantity: line.quantity.toString(),
      condition: line.condition,
      unitCostBase: costOfLine.get(line.invoiceLineId) ?? null,
    })),
  };
}

async function costOfInvoiceLines(
  tx: Prisma.TransactionClient,
  row: ReturnRow,
): Promise<Map<string, string | null>> {
  const ids = [...new Set(row.lines.map((line) => line.invoiceLineId))];
  if (ids.length === 0) {
    return new Map();
  }
  const lines = await tx.invoiceLine.findMany({
    where: { id: { in: ids } },
    select: { id: true, unitCostBase: true },
  });
  return new Map(
    lines.map((line) => [line.id, line.unitCostBase?.toString() ?? null]),
  );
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
