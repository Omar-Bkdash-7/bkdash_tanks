import type {
  CategoriesListMessage,
  CategoriesListResponse,
  CategoryCreateMessage,
  CategoryCreateResponse,
  CategorySnapshot,
  CategoryUpdateMessage,
  CategoryUpdateResponse,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';

/** Structural surface the category service needs. */
type DbClient = Pick<Prisma.TransactionClient, 'itemCategory'>;

export interface CategoriesServiceOptions {
  prisma: DbClient;
}

function toCategorySnapshot(row: {
  id: string;
  name: string;
  nameEn: string | null;
  sortOrder: number;
  isActive: boolean;
}): CategorySnapshot {
  return {
    categoryId: row.id,
    name: row.name,
    nameEn: row.nameEn,
    sortOrder: row.sortOrder,
    isActive: row.isActive,
  };
}

/**
 * Item categories of docs/design/05-inventory.md — the grouping behind the
 * catalogue filters and the UI pickers (M2.2).
 *
 * Categories are never deleted either: an archived category keeps its items,
 * and `isActive = false` simply hides it from the pickers. No event is
 * published: the category is a display grouping, and `inventory.item.changed`
 * already carries the item rows sales and the gateway mirror.
 */
export class CategoriesService {
  private readonly prisma: DbClient;

  constructor(options: CategoriesServiceOptions) {
    this.prisma = options.prisma;
  }

  async create(message: CategoryCreateMessage): Promise<CategoryCreateResponse> {
    const row = await this.prisma.itemCategory.create({
      data: {
        name: message.name,
        ...(message.nameEn === undefined ? {} : { nameEn: message.nameEn }),
        ...(message.sortOrder === undefined
          ? {}
          : { sortOrder: message.sortOrder }),
        createdBy: message.actor.userId,
      },
    });
    return { ok: true, category: toCategorySnapshot(row) };
  }

  async update(message: CategoryUpdateMessage): Promise<CategoryUpdateResponse> {
    const existing = await this.prisma.itemCategory.findUnique({
      where: { id: message.categoryId },
      select: { id: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    const data: Prisma.ItemCategoryUpdateInput = {
      updatedBy: message.actor.userId,
    };
    if (message.name !== undefined) data.name = message.name;
    if (message.nameEn !== undefined) data.nameEn = message.nameEn;
    if (message.sortOrder !== undefined) data.sortOrder = message.sortOrder;
    if (message.isActive !== undefined) data.isActive = message.isActive;

    const row = await this.prisma.itemCategory.update({
      where: { id: message.categoryId },
      data,
    });
    return { ok: true, category: toCategorySnapshot(row) };
  }

  async list(message: CategoriesListMessage): Promise<CategoriesListResponse> {
    const where: Prisma.ItemCategoryWhereInput = message.includeInactive
      ? {}
      : { isActive: true };

    const [rows, total] = await Promise.all([
      this.prisma.itemCategory.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.itemCategory.count({ where }),
    ]);

    return {
      ok: true,
      categories: rows.map((row) => toCategorySnapshot(row)),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
