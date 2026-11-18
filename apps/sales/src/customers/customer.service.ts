import type {
  CustomerCreateMessage,
  CustomerCreateResponse,
  CustomerGetMessage,
  CustomerGetResponse,
  CustomerSnapshot,
  CustomerUpdateMessage,
  CustomerUpdateResponse,
  CustomersListMessage,
  CustomersListResponse,
} from '@bkdash/contracts';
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

  constructor(options: { prisma: PrismaService }) {
    this.prisma = options.prisma;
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
