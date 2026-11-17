import type { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type {
  BomActivateMessage,
  BomActivateResponse,
  BomCreateMessage,
  BomCreateResponse,
  BomGetMessage,
  BomGetResponse,
  BomLineInput,
  BomLineSnapshot,
  BomSnapshot,
  BomsListMessage,
  BomsListResponse,
  BomUpdateMessage,
  BomUpdateResponse,
} from '@bkdash/contracts';

/**
 * Recipes of docs/design/07-production.md (M3.2).
 *
 * - A recipe is created DRAFT and carries the snapshots inventory gave at
 *   entry time (`inventory.items.resolve`), so a later rename never rewrites
 *   it. An ARCHIVED item is refused: a recipe is a plan for the future, and
 *   planning with a retired material silently builds a run that inventory
 *   cannot price.
 * - Activation archives the product's previous ACTIVE recipe and activates
 *   the new one in ONE transaction. The partial unique index
 *   (`boms_one_active_per_item`) is the backstop; the archive step is what
 *   keeps it satisfiable.
 * - Versioning is the design's rule: editing an ACTIVE recipe means creating
 *   the next version, so an old run keeps pointing at the version it used
 *   through `production_run_outputs.bomId`.
 *
 * Authorization is the gateway's (`production:write`/`production:read`,
 * M3.7); the actor is recorded on the audit columns.
 */

/** What the service needs to know about an item (inventory's snapshot). */
export interface ResolvedItem {
  itemId: string;
  sku: string;
  name: string;
  unitCode: string;
}

/** Inventory's answer: the snapshot, or why it refused it. */
export type ResolveOutcome =
  | { ok: true; item: ResolvedItem }
  | { ok: false; reason: 'not_found' | 'archived' };

/** `inventory.items.resolve`, injected so tests need no broker. */
export interface ItemsResolver {
  resolve(itemId: string): Promise<ResolveOutcome>;
}

export interface BomServiceOptions {
  prisma: PrismaService;
  items: ItemsResolver;
}

export const BOM_INCLUDE = {
  lines: { orderBy: { materialSku: 'asc' } },
} satisfies Prisma.BomInclude;

type BomWithLines = Prisma.BomGetPayload<{ include: typeof BOM_INCLUDE }>;

type ItemRefusal = { ok: false; reason: 'unknown_item' | 'archived_item'; itemIds: string[] };

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function toSnapshot(row: BomWithLines): BomSnapshot {
  return {
    bomId: row.id,
    itemId: row.itemId,
    itemSku: row.itemSku,
    itemName: row.itemName,
    version: row.version,
    status: row.status,
    name: row.name,
    notes: row.notes,
    activatedAt: row.activatedAt === null ? null : row.activatedAt.toISOString(),
    activatedBy: row.activatedBy,
    lines: row.lines.map(
      (line): BomLineSnapshot => ({
        lineId: line.id,
        materialItemId: line.materialItemId,
        materialSku: line.materialSku,
        materialName: line.materialName,
        unitCode: line.unitCode,
        quantityPerUnit: line.quantityPerUnit.toString(),
        wastePercent: line.wastePercent.toString(),
      }),
    ),
  };
}

export class BomService {
  private readonly prisma: PrismaService;
  private readonly items: ItemsResolver;

  constructor(options: BomServiceOptions) {
    this.prisma = options.prisma;
    this.items = options.items;
  }

  async create(message: BomCreateMessage): Promise<BomCreateResponse> {
    const product = await this.resolveOne(message.itemId);
    if (product.ok === false) {
      return this.refuse(product);
    }

    const duplicate = firstDuplicate(message.lines);
    if (duplicate !== undefined) {
      return { ok: false, reason: 'duplicate_material', itemIds: [duplicate] };
    }

    const materials = await this.resolveMaterials(message.lines);
    if (materials.ok === false) {
      return materials;
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const bomId = await this.prisma.$transaction(async (tx) => {
          const version = await this.nextVersion(tx, message.itemId);
          const created = await tx.bom.create({
            data: {
              itemId: message.itemId,
              itemSku: product.item.sku,
              itemName: product.item.name,
              version,
              status: 'DRAFT',
              ...(message.name === undefined ? {} : { name: message.name }),
              ...(message.notes === undefined ? {} : { notes: message.notes }),
              createdBy: message.actor.userId,
              lines: {
                create: message.lines.map((line) => {
                  const material = materials.items.get(line.materialItemId)!;
                  return {
                    materialItemId: line.materialItemId,
                    materialSku: material.sku,
                    materialName: material.name,
                    unitCode: material.unitCode,
                    quantityPerUnit: line.quantityPerUnit,
                    wastePercent: line.wastePercent ?? '0',
                  };
                }),
              },
            },
            select: { id: true },
          });
          return created.id;
        });
        return { ok: true, bom: await this.snapshot(bomId) };
      } catch (error) {
        // Two drafts created at the same instant derive the same version; the
        // unique (item_id, version) refuses the loser and it retries on the
        // next number. A third failure is somebody else's problem.
        if (!isUniqueViolation(error) || attempt === 2) {
          throw error;
        }
      }
    }

    // Unreachable: the loop either returns or throws.
    throw new Error('bom create: no version could be allocated');
  }

  async update(message: BomUpdateMessage): Promise<BomUpdateResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const bom = await this.lockBom(tx, message.bomId);
      if (bom === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      // An ACTIVE recipe is history the moment it is activated: changes make
      // the next version, never an edit in place.
      if (bom.status !== 'DRAFT') {
        return { ok: false as const, reason: 'not_draft' as const };
      }

      if (message.lines !== undefined) {
        const duplicate = firstDuplicate(message.lines);
        if (duplicate !== undefined) {
          return {
            ok: false as const,
            reason: 'duplicate_material' as const,
            itemIds: [duplicate],
          };
        }
        const materials = await this.resolveMaterials(message.lines);
        if (materials.ok === false) {
          return materials;
        }

        await tx.bomLine.deleteMany({ where: { bomId: bom.id } });
        await tx.bomLine.createMany({
          data: message.lines.map((line) => {
            const material = materials.items.get(line.materialItemId)!;
            return {
              bomId: bom.id,
              materialItemId: line.materialItemId,
              materialSku: material.sku,
              materialName: material.name,
              unitCode: material.unitCode,
              quantityPerUnit: line.quantityPerUnit,
              wastePercent: line.wastePercent ?? '0',
            };
          }),
        });
      }

      await tx.bom.update({
        where: { id: bom.id },
        data: {
          ...(message.name === undefined ? {} : { name: message.name }),
          ...(message.notes === undefined ? {} : { notes: message.notes }),
          updatedBy: message.actor.userId,
        },
      });
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, bom: await this.snapshot(message.bomId) };
  }

  async activate(message: BomActivateMessage): Promise<BomActivateResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const bom = await this.lockBom(tx, message.bomId);
      if (bom === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (bom.status === 'ARCHIVED') {
        return { ok: false as const, reason: 'archived' as const };
      }
      if (bom.status === 'ACTIVE') {
        return { ok: true as const }; // Idempotent: already the one in use.
      }

      // Archive first: the partial unique index allows one ACTIVE row per
      // product, so activating before archiving would collide with itself.
      await tx.bom.updateMany({
        where: {
          itemId: bom.itemId,
          status: 'ACTIVE',
          id: { not: bom.id },
        },
        data: { status: 'ARCHIVED', updatedBy: message.actor.userId },
      });
      await tx.bom.update({
        where: { id: bom.id },
        data: {
          status: 'ACTIVE',
          activatedAt: new Date(),
          activatedBy: message.actor.userId,
          updatedBy: message.actor.userId,
        },
      });
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, bom: await this.snapshot(message.bomId) };
  }

  async get(message: BomGetMessage): Promise<BomGetResponse> {
    const bom = await this.prisma.bom.findUnique({
      where: { id: message.bomId },
      include: BOM_INCLUDE,
    });
    if (bom === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, bom: toSnapshot(bom) };
  }

  /** A product's recipe and all its versions, newest first. */
  async list(message: BomsListMessage): Promise<BomsListResponse> {
    const where: Prisma.BomWhereInput = {
      ...(message.itemId === undefined ? {} : { itemId: message.itemId }),
      ...(message.status === undefined ? {} : { status: message.status }),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.bom.count({ where }),
      this.prisma.bom.findMany({
        where,
        include: BOM_INCLUDE,
        orderBy: [{ itemId: 'asc' }, { version: 'desc' }],
        skip: message.offset,
        take: message.limit,
      }),
    ]);
    return {
      ok: true,
      boms: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  private async snapshot(bomId: string): Promise<BomSnapshot> {
    const bom = await this.prisma.bom.findUniqueOrThrow({
      where: { id: bomId },
      include: BOM_INCLUDE,
    });
    return toSnapshot(bom);
  }

  /** `SELECT ... FOR UPDATE` on the recipe row (activation and edits). */
  private async lockBom(
    tx: Prisma.TransactionClient,
    bomId: string,
  ): Promise<{ id: string; itemId: string; status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' } | null> {
    const rows = await tx.$queryRawUnsafe<
      Array<{ id: string; item_id: string; status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' }>
    >(
      'SELECT id, item_id, status FROM boms WHERE id = $1::uuid FOR UPDATE',
      bomId,
    );
    const row = rows[0];
    return row === undefined
      ? null
      : { id: row.id, itemId: row.item_id, status: row.status };
  }

  private async nextVersion(
    tx: Prisma.TransactionClient,
    itemId: string,
  ): Promise<number> {
    const latest = await tx.bom.aggregate({
      where: { itemId },
      _max: { version: true },
    });
    return (latest._max.version ?? 0) + 1;
  }

  private async resolveOne(itemId: string): Promise<ResolveOutcome> {
    return this.items.resolve(itemId);
  }

  private refuse(
    refusal: { ok: false; reason: 'not_found' | 'archived' },
  ): ItemRefusal {
    return {
      ok: false,
      reason: refusal.reason === 'archived' ? 'archived_item' : 'unknown_item',
      itemIds: [],
    };
  }

  private async resolveMaterials(
    lines: readonly BomLineInput[],
  ): Promise<
    | { ok: true; items: Map<string, ResolvedItem> }
    | ItemRefusal
  > {
    const items = new Map<string, ResolvedItem>();
    const unknown: string[] = [];
    const archived: string[] = [];
    for (const materialItemId of new Set(lines.map((line) => line.materialItemId))) {
      const outcome = await this.items.resolve(materialItemId);
      if (outcome.ok) {
        items.set(materialItemId, outcome.item);
      } else if (outcome.reason === 'archived') {
        archived.push(materialItemId);
      } else {
        unknown.push(materialItemId);
      }
    }
    if (archived.length > 0) {
      return { ok: false, reason: 'archived_item', itemIds: archived };
    }
    if (unknown.length > 0) {
      return { ok: false, reason: 'unknown_item', itemIds: unknown };
    }
    return { ok: true, items };
  }
}

/** The first material that appears twice in one recipe line set. */
function firstDuplicate(lines: readonly BomLineInput[]): string | undefined {
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.materialItemId)) {
      return line.materialItemId;
    }
    seen.add(line.materialItemId);
  }
  return undefined;
}
