import type {
  ExpenseCategoriesListMessage,
  ExpenseCategoriesListResponse,
  ExpenseCategoryCreateMessage,
  ExpenseCategoryCreateResponse,
  ExpenseCategorySnapshot,
  ExpenseCategoryUpdateMessage,
  ExpenseCategoryUpdateResponse,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { uniqueViolation } from '../accounts/accounts.service.js';
import { recordAudit } from '../audit/audit-trail.js';

/**
 * Expense categories (M5.5, `expense_categories` of 10-finance.md). Master
 * data: a category is retired with `isActive = false` and keeps its expenses,
 * because the reports group by its code (M5.8's `expenses.total` dimension).
 */
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One insert, no read-then-check: `code` is unique in the database, and the
   * constraint is the claim (M5.5b). Concurrent requests with the same code
   * race on the index; every loser answers `duplicate_code` rather than a 500
   * from a raw P2002.
   */
  async create(
    message: ExpenseCategoryCreateMessage,
  ): Promise<ExpenseCategoryCreateResponse> {
    let row: CategoryRow;
    try {
      row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.expenseCategory.create({
          data: {
            code: message.code,
            name: message.name,
            nameEn: message.nameEn ?? null,
            sortOrder: message.sortOrder,
            createdBy: message.actor.userId,
            updatedBy: message.actor.userId,
          },
        });
        await recordAudit(tx, {
          entityType: 'ExpenseCategory',
          entityId: created.id,
          action: 'CREATE',
          changes: {
            code: [null, created.code],
            name: [null, created.name],
          },
          actorId: message.actor.userId,
        });
        return created;
      });
    } catch (error) {
      // A category has one unique rule (`code`); anything else is not ours to
      // translate.
      if (uniqueViolation(error) === 'code') {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }

    return { ok: true, category: toSnapshot(row) };
  }

  async update(
    message: ExpenseCategoryUpdateMessage,
  ): Promise<ExpenseCategoryUpdateResponse> {
    const existing = await this.prisma.expenseCategory.findUnique({
      where: { id: message.categoryId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    const row = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.expenseCategory.update({
        where: { id: existing.id },
        data: {
          ...(message.name === undefined ? {} : { name: message.name }),
          ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
          ...(message.sortOrder === undefined
            ? {}
            : { sortOrder: message.sortOrder }),
          ...(message.isActive === undefined
            ? {}
            : { isActive: message.isActive }),
          updatedBy: message.actor.userId,
        },
      });

      const changes: Record<string, [unknown, unknown]> = {};
      if (message.name !== undefined) changes['name'] = [existing.name, updated.name];
      if (message.nameEn !== undefined) {
        changes['nameEn'] = [existing.nameEn, updated.nameEn];
      }
      if (message.sortOrder !== undefined) {
        changes['sortOrder'] = [existing.sortOrder, updated.sortOrder];
      }
      if (message.isActive !== undefined) {
        changes['isActive'] = [existing.isActive, updated.isActive];
      }
      if (Object.keys(changes).length > 0) {
        await recordAudit(tx, {
          entityType: 'ExpenseCategory',
          entityId: updated.id,
          action: 'UPDATE',
          changes,
          actorId: message.actor.userId,
        });
      }
      return updated;
    });

    return { ok: true, category: toSnapshot(row) };
  }

  async list(
    message: ExpenseCategoriesListMessage,
  ): Promise<ExpenseCategoriesListResponse> {
    const where: Prisma.ExpenseCategoryWhereInput =
      message.isActive === undefined ? {} : { isActive: message.isActive };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.expenseCategory.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.expenseCategory.count({ where }),
    ]);

    return {
      ok: true,
      categories: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}

type CategoryRow = Prisma.ExpenseCategoryGetPayload<object>;

export function toSnapshot(row: CategoryRow): ExpenseCategorySnapshot {
  return {
    categoryId: row.id,
    code: row.code,
    name: row.name,
    nameEn: row.nameEn,
    sortOrder: row.sortOrder,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
