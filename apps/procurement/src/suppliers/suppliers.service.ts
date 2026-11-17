import type {
  SupplierCreateMessage,
  SupplierCreateResponse,
  SupplierDeactivateMessage,
  SupplierDeactivateResponse,
  SupplierGetMessage,
  SupplierGetResponse,
  SupplierSnapshot,
  SupplierUpdateMessage,
  SupplierUpdateResponse,
  SuppliersListMessage,
  SuppliersListResponse,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Suppliers of docs/design/06-procurement.md: master data that is
 * deactivated, never deleted (02-conventions.md "Deletion"). Codes are unique;
 * everything else is editable while the supplier lives.
 *
 * No event is published here: the event catalog of 12-events.md has no
 * supplier event — invoices and payments are what other services care about.
 *
 * Authorization is the gateway's (`procurement:write`/`procurement:read`,
 * M2.11); the actor is recorded on the audit columns.
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

type SupplierRow = Prisma.SupplierGetPayload<Record<string, never>>;

function toSnapshot(row: SupplierRow): SupplierSnapshot {
  return {
    supplierId: row.id,
    code: row.code,
    name: row.name,
    contactName: row.contactName,
    phone: row.phone,
    email: row.email,
    address: row.address,
    taxNumber: row.taxNumber,
    defaultCurrency: row.defaultCurrency,
    paymentTermsDays: row.paymentTermsDays,
    notes: row.notes,
    isActive: row.isActive,
  };
}

export class SuppliersService {
  private readonly prisma: PrismaService;

  constructor(options: { prisma: PrismaService }) {
    this.prisma = options.prisma;
  }

  async create(message: SupplierCreateMessage): Promise<SupplierCreateResponse> {
    try {
      const supplier = await this.prisma.supplier.create({
        data: {
          code: message.code,
          name: message.name,
          ...(message.contactName === undefined
            ? {}
            : { contactName: message.contactName }),
          ...(message.phone === undefined ? {} : { phone: message.phone }),
          ...(message.email === undefined ? {} : { email: message.email }),
          ...(message.address === undefined ? {} : { address: message.address }),
          ...(message.taxNumber === undefined
            ? {}
            : { taxNumber: message.taxNumber }),
          ...(message.defaultCurrency === undefined
            ? {}
            : { defaultCurrency: message.defaultCurrency }),
          ...(message.paymentTermsDays === undefined
            ? {}
            : { paymentTermsDays: message.paymentTermsDays }),
          ...(message.notes === undefined ? {} : { notes: message.notes }),
          createdBy: message.actor.userId,
        },
      });
      return { ok: true, supplier: toSnapshot(supplier) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async update(message: SupplierUpdateMessage): Promise<SupplierUpdateResponse> {
    const existing = await this.prisma.supplier.findUnique({
      where: { id: message.supplierId },
      select: { id: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    // Absent = unchanged, explicit null = cleared (the item-update convention).
    const data: Prisma.SupplierUpdateInput = { updatedBy: message.actor.userId };
    for (const field of [
      'code',
      'name',
      'contactName',
      'phone',
      'email',
      'address',
      'taxNumber',
      'defaultCurrency',
      'paymentTermsDays',
      'notes',
      'isActive',
    ] as const) {
      const value = message[field];
      if (value !== undefined) {
        (data as Record<string, unknown>)[field] = value;
      }
    }

    try {
      const supplier = await this.prisma.supplier.update({
        where: { id: message.supplierId },
        data,
      });
      return { ok: true, supplier: toSnapshot(supplier) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async get(message: SupplierGetMessage): Promise<SupplierGetResponse> {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: message.supplierId },
    });
    if (supplier === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, supplier: toSnapshot(supplier) };
  }

  /** Idempotent: a supplier that is already inactive stays inactive. */
  async deactivate(
    message: SupplierDeactivateMessage,
  ): Promise<SupplierDeactivateResponse> {
    const existing = await this.prisma.supplier.findUnique({
      where: { id: message.supplierId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (!existing.isActive) {
      return { ok: true, supplier: toSnapshot(existing) };
    }
    const supplier = await this.prisma.supplier.update({
      where: { id: message.supplierId },
      data: { isActive: false, updatedBy: message.actor.userId },
    });
    return { ok: true, supplier: toSnapshot(supplier) };
  }

  async list(message: SuppliersListMessage): Promise<SuppliersListResponse> {
    const where: Prisma.SupplierWhereInput = {
      ...(message.includeInactive ? {} : { isActive: true }),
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
            ],
          }),
    };

    const [suppliers, total] = await this.prisma.$transaction([
      this.prisma.supplier.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.supplier.count({ where }),
    ]);

    return {
      ok: true,
      suppliers: suppliers.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
