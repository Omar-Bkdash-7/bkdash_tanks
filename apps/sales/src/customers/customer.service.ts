import {
  SALES_CUSTOMER_APPROVED_EVENT,
  makeEventEnvelope,
  newEventId,
  type CustomerApproveMessage,
  type CustomerApproveResponse,
  type CustomerCreateMessage,
  type CustomerCreateResponse,
  type CustomerDeletionCheckMessage,
  type CustomerDeletionCheckResponse,
  type CustomerGetMessage,
  type CustomerGetResponse,
  type CustomerMeMessage,
  type CustomerMeResponse,
  type CustomerMergeMessage,
  type CustomerMergeResponse,
  type CustomerSnapshot,
  type CustomerUpdateMessage,
  type CustomerUpdateResponse,
  type CustomersListMessage,
  type CustomersListResponse,
} from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import { decimalOf } from '@bkdash/money';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit, sameDecimal } from '../audit/audit-trail.js';

/**
 * Customers of docs/design/08-sales.md: master data with a lifecycle status
 * (`ACTIVE`, `BLOCKED`, `PENDING_APPROVAL`, `MERGED`), never deleted
 * (02-conventions.md "Deletion").
 *
 * Two rules live here beyond the columns:
 *
 * - a `priceListId` must name an existing list — a dangling reference would
 *   surface much later as "this customer has no price", so it is refused at
 *   entry (`unknown_price_list`);
 * - a credit-limit change is written to `audit_trail` in the same
 *   transaction (M4.2 verify item), old and new value side by side. Assigning
 *   a different price list changes what the customer pays, so it rides in the
 *   same audit row.
 *
 * Authorization is the gateway's (`sales:write`/`sales:read`, M4.11); the
 * actor is recorded on the audit columns and in the audit trail.
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/** Which unique constraint a P2002 named (`code` or `user_id`). */
function uniqueTarget(error: unknown): string {
  const target =
    typeof error === 'object' && error !== null && 'meta' in error
      ? (error as { meta?: { target?: unknown } }).meta?.target
      : undefined;
  return Array.isArray(target) ? target.join(',') : String(target ?? '');
}

type CustomerRow = Prisma.CustomerGetPayload<Record<string, never>>;

function toSnapshot(row: CustomerRow): CustomerSnapshot {
  return {
    customerId: row.id,
    code: row.code,
    type: row.type,
    status: row.status,
    name: row.name,
    contactName: row.contactName,
    phone: row.phone,
    email: row.email,
    address: row.address,
    city: row.city,
    userId: row.userId,
    priceListId: row.priceListId,
    creditLimitBase: row.creditLimitBase?.toString() ?? null,
    paymentTermsDays: row.paymentTermsDays,
    taxNumber: row.taxNumber,
    mergedIntoId: row.mergedIntoId,
    notes: row.notes,
  };
}

export class CustomerService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;

  constructor(options: { prisma: PrismaService; outbox: OutboxService }) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
  }

  private async priceListExists(priceListId: string): Promise<boolean> {
    const row = await this.prisma.priceList.findUnique({
      where: { id: priceListId },
      select: { id: true },
    });
    return row !== null;
  }

  async create(message: CustomerCreateMessage): Promise<CustomerCreateResponse> {
    if (
      message.priceListId !== undefined &&
      !(await this.priceListExists(message.priceListId))
    ) {
      return { ok: false, reason: 'unknown_price_list' };
    }

    try {
      const customer = await this.prisma.$transaction(async (tx) => {
        const created = await tx.customer.create({
          data: {
            code: message.code,
            type: message.type,
            ...(message.status === undefined ? {} : { status: message.status }),
            name: message.name,
            ...(message.contactName === undefined
              ? {}
              : { contactName: message.contactName }),
            ...(message.phone === undefined ? {} : { phone: message.phone }),
            ...(message.email === undefined ? {} : { email: message.email }),
            ...(message.address === undefined
              ? {}
              : { address: message.address }),
            ...(message.city === undefined ? {} : { city: message.city }),
            ...(message.userId === undefined
              ? {}
              : { userId: message.userId }),
            ...(message.priceListId === undefined
              ? {}
              : { priceListId: message.priceListId }),
            ...(message.creditLimitBase === undefined
              ? {}
              : { creditLimitBase: message.creditLimitBase }),
            ...(message.paymentTermsDays === undefined
              ? {}
              : { paymentTermsDays: message.paymentTermsDays }),
            ...(message.taxNumber === undefined
              ? {}
              : { taxNumber: message.taxNumber }),
            ...(message.notes === undefined ? {} : { notes: message.notes }),
            createdBy: message.actor.userId,
          },
        });

        // A limit decided at entry is a credit decision worth keeping.
        if (message.creditLimitBase !== undefined) {
          await recordAudit(tx, {
            entityType: 'Customer',
            entityId: created.id,
            action: 'CREATE',
            changes: {
              creditLimitBase: [null, message.creditLimitBase],
              priceListId: [null, message.priceListId ?? null],
            },
            actorId: message.actor.userId,
          });
        }
        return created;
      });
      return { ok: true, customer: toSnapshot(customer) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return {
          ok: false,
          reason: uniqueTarget(error).includes('user_id')
            ? 'duplicate_user'
            : 'duplicate_code',
        };
      }
      throw error;
    }
  }

  async update(message: CustomerUpdateMessage): Promise<CustomerUpdateResponse> {
    const existing = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }
    // A merged record is a tombstone; the userId now lives on its target
    // (08-sales.md rule 6, M4.3). Editing it would resurrect a dead row.
    if (existing.status === 'MERGED') {
      return { ok: false, reason: 'merged_customer' };
    }
    if (
      message.priceListId !== undefined &&
      message.priceListId !== null &&
      !(await this.priceListExists(message.priceListId))
    ) {
      return { ok: false, reason: 'unknown_price_list' };
    }

    // Absent = unchanged, explicit null = cleared (the item-update convention).
    const data: Prisma.CustomerUpdateInput = { updatedBy: message.actor.userId };
    for (const field of [
      'code',
      'type',
      'status',
      'name',
      'contactName',
      'phone',
      'email',
      'address',
      'city',
      'priceListId',
      'creditLimitBase',
      'paymentTermsDays',
      'taxNumber',
      'notes',
    ] as const) {
      const value = message[field];
      if (value !== undefined) {
        (data as Record<string, unknown>)[field] = value;
      }
    }

    const changes: Record<string, [unknown, unknown]> = {};
    if (message.creditLimitBase !== undefined) {
      const before = existing.creditLimitBase?.toString() ?? null;
      if (!sameDecimal(before, message.creditLimitBase)) {
        changes['creditLimitBase'] = [before, message.creditLimitBase];
      }
    }
    if (
      message.priceListId !== undefined &&
      message.priceListId !== existing.priceListId
    ) {
      changes['priceListId'] = [existing.priceListId, message.priceListId];
    }

    try {
      const customer = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.customer.update({
          where: { id: message.customerId },
          data,
        });
        if (Object.keys(changes).length > 0) {
          await recordAudit(tx, {
            entityType: 'Customer',
            entityId: updated.id,
            action: 'UPDATE',
            changes,
            actorId: message.actor.userId,
          });
        }
        return updated;
      });
      return { ok: true, customer: toSnapshot(customer) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  /**
   * Staff approval of a self-registered customer (M4.3, rule 6): the type and
   * the price list are the decision, the status becomes ACTIVE, and the
   * approval email is published through the outbox in the same transaction.
   *
   * A customer without an account is not waiting for approval
   * (`not_registered`), and a MERGED tombstone is never approved.
   * Re-approving an ACTIVE customer updates the type/list but publishes no
   * second email — the transition is what the customer is told about.
   */
  async approve(
    message: CustomerApproveMessage,
  ): Promise<CustomerApproveResponse> {
    const existing = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status === 'MERGED') {
      return { ok: false, reason: 'merged_customer' };
    }
    if (existing.userId === null) {
      return { ok: false, reason: 'not_registered' };
    }
    if (
      message.priceListId !== undefined &&
      !(await this.priceListExists(message.priceListId))
    ) {
      return { ok: false, reason: 'unknown_price_list' };
    }

    const wasActive = existing.status === 'ACTIVE';
    const priceListChanged =
      message.priceListId !== undefined &&
      message.priceListId !== existing.priceListId;
    const customer = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.customer.update({
        where: { id: message.customerId },
        data: {
          type: message.type,
          status: 'ACTIVE',
          ...(message.priceListId === undefined
            ? {}
            : { priceListId: message.priceListId }),
          updatedBy: message.actor.userId,
        },
      });

      // Choosing the price list is a price decision, so it is audited with
      // the credit limit of M4.2.
      if (priceListChanged) {
        await recordAudit(tx, {
          entityType: 'Customer',
          entityId: updated.id,
          action: 'UPDATE',
          changes: {
            priceListId: [existing.priceListId, message.priceListId],
          },
          actorId: message.actor.userId,
        });
      }

      if (!wasActive && updated.userId !== null && updated.email !== null) {
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: SALES_CUSTOMER_APPROVED_EVENT,
            version: 1,
            producer: 'sales',
            occurredAt: new Date().toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: {
              customerId: updated.id,
              userId: updated.userId,
              email: updated.email,
              locale: message.locale,
            },
          }),
          { aggregateType: 'Customer', aggregateId: updated.id },
        );
      }
      return updated;
    });
    return { ok: true, customer: toSnapshot(customer) };
  }

  /**
   * Merge a self-registered customer into an existing one (rule 6). The
   * account moves to the target, the source becomes a `MERGED` tombstone
   * pointing at it, and `userId` is cleared there — so exactly one active
   * record is linked to the account (`customers.user_id` is unique).
   */
  async merge(
    message: CustomerMergeMessage,
  ): Promise<CustomerMergeResponse> {
    if (message.customerId === message.intoCustomerId) {
      return { ok: false, reason: 'self_merge' };
    }
    const [source, target] = await Promise.all([
      this.prisma.customer.findUnique({ where: { id: message.customerId } }),
      this.prisma.customer.findUnique({
        where: { id: message.intoCustomerId },
      }),
    ]);
    if (source === null || target === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (source.status === 'MERGED') {
      return { ok: false, reason: 'merged_customer' };
    }
    if (target.status === 'MERGED') {
      return { ok: false, reason: 'target_not_available' };
    }
    if (source.userId === null) {
      return { ok: false, reason: 'not_registered' };
    }
    if (target.userId !== null && target.userId !== source.userId) {
      return { ok: false, reason: 'target_has_user' };
    }

    const userId = source.userId;
    const { customer, merged } = await this.prisma.$transaction(async (tx) => {
      // Clear the source first: `customers.user_id` is unique, so the two
      // updates cannot be one statement.
      const mergedRow = await tx.customer.update({
        where: { id: source.id },
        data: {
          userId: null,
          status: 'MERGED',
          mergedIntoId: target.id,
          updatedBy: message.actor.userId,
        },
      });
      const targetRow = await tx.customer.update({
        where: { id: target.id },
        data: { userId, updatedBy: message.actor.userId },
      });
      return { customer: targetRow, merged: mergedRow };
    });
    return {
      ok: true,
      customer: toSnapshot(customer),
      merged: toSnapshot(merged),
    };
  }

  /**
   * M4.11: the customer the token belongs to. `userId` is unique, so the claim
   * cannot name two records; no record is `not_found`, and the answer never
   * depends on anything the caller controls besides `sub`.
   */
  async me(message: CustomerMeMessage): Promise<CustomerMeResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { userId: message.userId },
    });
    if (customer === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, customer: toSnapshot(customer) };
  }

  /**
   * P0.8: may this account be erased? The answer is a financial one, so it
   * comes from the ledger and the order table, not from the auth row:
   *
   * - **balance ≠ 0 in ANY currency** blocks. A customer who owes, or whom we
   *   owe, cannot become an anonymous row without losing the counterparty of
   *   a live balance. Currency sums are per currency by design: a credit in
   *   SYP does not cancel a debt in USD.
   * - **an order still moving** (DRAFT, REQUESTED, CONFIRMED,
   *   PARTIALLY_INVOICED) blocks. It would either be stranded or post a new
   *   ledger entry against an erased customer.
   *
   * A user with no customer record is allowed: that is the ordinary
   * "registered, never linked" account.
   */
  async deletionCheck(
    message: CustomerDeletionCheckMessage,
  ): Promise<CustomerDeletionCheckResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { userId: message.userId },
      select: { id: true },
    });
    if (customer === null) {
      return { ok: true, customerId: null };
    }

    const [balances, openOrders] = await this.prisma.$transaction([
      this.prisma.customerLedgerEntry.groupBy({
        by: ['currency'],
        where: { customerId: customer.id },
        _sum: { amount: true },
      }),
      this.prisma.salesOrder.count({
        where: {
          customerId: customer.id,
          status: { in: ['DRAFT', 'REQUESTED', 'CONFIRMED', 'PARTIALLY_INVOICED'] },
        },
      }),
    ]);

    const nonZero = balances
      .map((row) => ({
        currency: row.currency,
        amount: decimalOf(row._sum.amount ?? 0),
      }))
      .filter((row) => !row.amount.isZero())
      .map((row) => ({ currency: row.currency, amount: row.amount.toString() }));

    if (nonZero.length > 0) {
      return {
        ok: false,
        reason: 'balance_not_zero',
        balances: nonZero,
        openOrders,
      };
    }
    if (openOrders > 0) {
      return {
        ok: false,
        reason: 'open_orders',
        balances: [],
        openOrders,
      };
    }
    return { ok: true, customerId: customer.id };
  }

  async get(message: CustomerGetMessage): Promise<CustomerGetResponse> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: message.customerId },
    });
    if (customer === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, customer: toSnapshot(customer) };
  }

  async list(message: CustomersListMessage): Promise<CustomersListResponse> {
    const where: Prisma.CustomerWhereInput = {
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.priceListId === undefined
        ? {}
        : { priceListId: message.priceListId }),
      ...(message.status === undefined && !message.includeMerged
        ? { status: { not: 'MERGED' } }
        : {}),
      ...(message.search === undefined
        ? {}
        : {
            OR: [
              { code: { contains: message.search, mode: 'insensitive' } },
              { name: { contains: message.search, mode: 'insensitive' } },
              {
                contactName: { contains: message.search, mode: 'insensitive' },
              },
              { phone: { contains: message.search } },
              { email: { contains: message.search, mode: 'insensitive' } },
            ],
          }),
    };

    const [customers, total] = await this.prisma.$transaction([
      this.prisma.customer.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.customer.count({ where }),
    ]);

    return {
      ok: true,
      customers: customers.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
