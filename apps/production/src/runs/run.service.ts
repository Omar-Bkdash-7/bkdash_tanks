import {
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  makeEventEnvelope,
  newEventId,
  type RunCancelMessage,
  type RunCancelResponse,
  type RunCompleteMessage,
  type RunCompleteResponse,
  type RunCreateMessage,
  type RunCreateResponse,
  type RunGetMessage,
  type RunGetResponse,
  type RunMaterialInput,
  type RunOutputInput,
  type RunResendMessage,
  type RunResendResponse,
  type RunReverseMessage,
  type RunReverseResponse,
  type RunSnapshot,
  type RunStartMessage,
  type RunStartResponse,
  type RunsListMessage,
  type RunsListResponse,
  type RunUpdateMessage,
  type RunUpdateResponse,
} from '@bkdash/contracts';
import { formatDocNo, nextDocNo } from '@bkdash/common';
import { OutboxService } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemsResolver } from '../boms/bom.service.js';
import {
  allocationWeight,
  plannedMaterialQuantity,
  quantityPerUnitSum,
} from './quantities.js';

/**
 * Production runs of docs/design/07-production.md (M3.3), flow 3 of
 * 13-flows.md.
 *
 * The run is planned from its outputs' recipes: every material's
 * `plannedQty` (recipe x (good + reject), waste included) and every output's
 * `allocationWeight` are derived here, never accepted from the caller. The
 * operator edits `actualQty` and the good/rejected quantities; the plan moves
 * with them, which is what makes the waste report (M3.7) a comparison rather
 * than two unrelated numbers.
 *
 * Completion is the interesting transition: it flips the run to COMPLETED,
 * sets `inventoryStatus = PENDING`, records the status history and writes
 * `production.run.completed.v1` — all in ONE transaction. A committed run
 * always has its event; an event never describes a run that did not complete.
 */
export const RUN_INCLUDE = {
  outputs: { orderBy: { lineNo: 'asc' } },
  materials: { orderBy: { materialSku: 'asc' } },
} satisfies Prisma.ProductionRunInclude;

type RunWithLines = Prisma.ProductionRunGetPayload<{
  include: typeof RUN_INCLUDE;
}>;

type PlanRefusal = {
  ok: false;
  reason:
    | 'recipe_not_found'
    | 'recipe_not_active'
    | 'duplicate_output'
    | 'unknown_item';
  itemIds?: string[];
};

type PlannedOutput = {
  bomId: string;
  itemId: string;
  itemSku: string;
  itemName: string;
  unitCode: string;
  goodQty: string;
  rejectQty: string;
  weight: string;
};

type PlannedMaterial = {
  materialItemId: string;
  materialSku: string;
  materialName: string;
  unitCode: string;
  plannedQty: string;
};

type Plan = { outputs: PlannedOutput[]; materials: PlannedMaterial[] };

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dateOnly(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function toSnapshot(row: RunWithLines): RunSnapshot {
  return {
    runId: row.id,
    runNo: row.runNo,
    status: row.status,
    inventoryStatus: row.inventoryStatus,
    inventoryError: row.inventoryError,
    equipmentId: row.equipmentId,
    shift: row.shift,
    plannedDate: row.plannedDate === null ? null : isoDate(row.plannedDate),
    businessDate: row.businessDate === null ? null : isoDate(row.businessDate),
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    completedAt: row.completedAt === null ? null : row.completedAt.toISOString(),
    salesOrderId: row.salesOrderId,
    materialCostBase:
      row.materialCostBase === null ? null : row.materialCostBase.toString(),
    extraCostBase: row.extraCostBase.toString(),
    totalCostBase:
      row.totalCostBase === null ? null : row.totalCostBase.toString(),
    note: row.note,
    version: row.version,
    cancelledAt:
      row.cancelledAt === null ? null : row.cancelledAt.toISOString(),
    cancelledBy: row.cancelledBy,
    cancelReason: row.cancelReason,
    outputs: row.outputs.map((output) => ({
      lineId: output.id,
      lineNo: output.lineNo,
      itemId: output.itemId,
      itemSku: output.itemSku,
      itemName: output.itemName,
      unitCode: output.unitCode,
      bomId: output.bomId,
      goodQty: output.goodQty.toString(),
      rejectQty: output.rejectQty.toString(),
      allocationWeight:
        output.allocationWeight === null
          ? null
          : output.allocationWeight.toString(),
      unitCostBase:
        output.unitCostBase === null ? null : output.unitCostBase.toString(),
      totalCostBase:
        output.totalCostBase === null ? null : output.totalCostBase.toString(),
    })),
    materials: row.materials.map((material) => ({
      lineId: material.id,
      materialItemId: material.materialItemId,
      materialSku: material.materialSku,
      materialName: material.materialName,
      unitCode: material.unitCode,
      plannedQty:
        material.plannedQty === null ? null : material.plannedQty.toString(),
      actualQty: material.actualQty.toString(),
      unitCostBase:
        material.unitCostBase === null ? null : material.unitCostBase.toString(),
      totalCostBase:
        material.totalCostBase === null ? null : material.totalCostBase.toString(),
    })),
  };
}

export class RunService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly items: ItemsResolver;

  constructor(options: {
    prisma: PrismaService;
    outbox: OutboxService;
    /** `inventory.items.resolve`: the finished product's unit and existence. */
    items: ItemsResolver;
  }) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.items = options.items;
  }

  async create(message: RunCreateMessage): Promise<RunCreateResponse> {
    const plan = await this.plan(message.outputs);
    if (plan.ok === false) {
      return plan;
    }
    const materials = this.applyActuals(plan.materials, message.materials);
    if (materials.ok === false) {
      return materials;
    }

    const businessDate = message.businessDate ?? today();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const runId = await this.prisma.$transaction(async (tx) => {
          const year = dateOnly(businessDate).getUTCFullYear();
          const runNo = formatDocNo(
            'PRD',
            year,
            await nextDocNo(tx, 'PRD', year),
          );
          const created = await tx.productionRun.create({
            data: {
              runNo,
              status: 'PLANNED',
              inventoryStatus: 'NOT_REQUIRED',
              ...(message.equipmentId === undefined
                ? {}
                : { equipmentId: message.equipmentId }),
              ...(message.shift === undefined ? {} : { shift: message.shift }),
              ...(message.plannedDate === undefined
                ? {}
                : { plannedDate: dateOnly(message.plannedDate) }),
              businessDate: dateOnly(businessDate),
              ...(message.salesOrderId === undefined
                ? {}
                : { salesOrderId: message.salesOrderId }),
              ...(message.note === undefined ? {} : { note: message.note }),
              createdBy: message.actor.userId,
              outputs: {
                create: plan.outputs.map((output, index) => ({
                  lineNo: index + 1,
                  itemId: output.itemId,
                  itemSku: output.itemSku,
                  itemName: output.itemName,
                  unitCode: output.unitCode,
                  bomId: output.bomId,
                  goodQty: output.goodQty,
                  rejectQty: output.rejectQty,
                  allocationWeight: output.weight,
                })),
              },
              materials: {
                create: materials.materials.map((material) => ({
                  materialItemId: material.materialItemId,
                  materialSku: material.materialSku,
                  materialName: material.materialName,
                  unitCode: material.unitCode,
                  plannedQty: material.plannedQty,
                  actualQty: material.actualQty,
                })),
              },
            },
            select: { id: true },
          });
          await tx.statusHistory.create({
            data: {
              entityType: 'ProductionRun',
              entityId: created.id,
              toStatus: 'PLANNED',
              actorId: message.actor.userId,
            },
          });
          return created.id;
        });
        return { ok: true, run: await this.snapshot(runId) };
      } catch (error) {
        // The PRD number is unique per year; a concurrent create that took the
        // same number must move to the next one, not fail the user's entry.
        if (!isUniqueViolation(error) || attempt === 2) {
          throw error;
        }
      }
    }
    throw new Error('run create: no document number could be allocated');
  }

  async update(message: RunUpdateMessage): Promise<RunUpdateResponse> {
    // The plan is derived before the transaction: `inventory.items.resolve`
    // is a network call and must not sit inside a row lock.
    const planned =
      message.outputs === undefined
        ? undefined
        : await this.plan(message.outputs);
    if (planned !== undefined && planned.ok === false) {
      return planned;
    }

    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked.status !== 'PLANNED' && locked.status !== 'IN_PROGRESS') {
        // A completed run is what happened; corrections are M3.5's reversal,
        // never an edit that makes the event and the rows disagree.
        return { ok: false as const, reason: 'not_editable' as const };
      }
      if (
        message.expectedVersion !== undefined &&
        message.expectedVersion !== locked.version
      ) {
        return { ok: false as const, reason: 'version_conflict' as const };
      }

      if (planned !== undefined && planned.ok === true) {
        const plan = planned;
        const materials = this.applyActuals(plan.materials, message.materials);
        if (materials.ok === false) {
          return materials;
        }
        await tx.productionRunOutput.deleteMany({
          where: { runId: message.runId },
        });
        await tx.productionRunMaterial.deleteMany({
          where: { runId: message.runId },
        });
        await tx.productionRunOutput.createMany({
          data: plan.outputs.map((output, index) => ({
            runId: message.runId,
            lineNo: index + 1,
            itemId: output.itemId,
            itemSku: output.itemSku,
            itemName: output.itemName,
            unitCode: output.unitCode,
            bomId: output.bomId,
            goodQty: output.goodQty,
            rejectQty: output.rejectQty,
            allocationWeight: output.weight,
          })),
        });
        await tx.productionRunMaterial.createMany({
          data: materials.materials.map((material) => ({
            runId: message.runId,
            materialItemId: material.materialItemId,
            materialSku: material.materialSku,
            materialName: material.materialName,
            unitCode: material.unitCode,
            plannedQty: material.plannedQty,
            actualQty: material.actualQty,
          })),
        });
      } else if (message.materials !== undefined) {
        const known = await tx.productionRunMaterial.findMany({
          where: { runId: message.runId },
          select: { materialItemId: true },
        });
        const knownIds = new Set(known.map((row) => row.materialItemId));
        const unknown = message.materials
          .map((material) => material.materialItemId)
          .filter((materialItemId) => !knownIds.has(materialItemId));
        if (unknown.length > 0) {
          return {
            ok: false as const,
            reason: 'unknown_material' as const,
            itemIds: unknown,
          };
        }
        for (const material of message.materials) {
          await tx.productionRunMaterial.updateMany({
            where: {
              runId: message.runId,
              materialItemId: material.materialItemId,
            },
            data: { actualQty: material.actualQty },
          });
        }
      }

      await tx.productionRun.update({
        where: { id: message.runId },
        data: {
          ...(message.equipmentId === undefined
            ? {}
            : { equipmentId: message.equipmentId }),
          ...(message.shift === undefined ? {} : { shift: message.shift }),
          ...(message.plannedDate === undefined
            ? {}
            : {
                plannedDate:
                  message.plannedDate === null
                    ? null
                    : dateOnly(message.plannedDate),
              }),
          ...(message.businessDate === undefined
            ? {}
            : { businessDate: dateOnly(message.businessDate) }),
          ...(message.note === undefined ? {} : { note: message.note }),
          version: locked.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  async start(message: RunStartMessage): Promise<RunStartResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked.status === 'IN_PROGRESS') {
        return { ok: true as const }; // Idempotent.
      }
      if (locked.status !== 'PLANNED') {
        return { ok: false as const, reason: 'not_planned' as const };
      }
      await tx.productionRun.update({
        where: { id: message.runId },
        data: {
          status: 'IN_PROGRESS',
          startedAt: new Date(),
          version: locked.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      await tx.statusHistory.create({
        data: {
          entityType: 'ProductionRun',
          entityId: message.runId,
          fromStatus: 'PLANNED',
          toStatus: 'IN_PROGRESS',
          actorId: message.actor.userId,
        },
      });
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  async complete(message: RunCompleteMessage): Promise<RunCompleteResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked.status !== 'PLANNED' && locked.status !== 'IN_PROGRESS') {
        return { ok: false as const, reason: 'not_completable' as const };
      }
      if (
        message.expectedVersion !== undefined &&
        message.expectedVersion !== locked.version
      ) {
        return { ok: false as const, reason: 'version_conflict' as const };
      }

      const run = await tx.productionRun.findUniqueOrThrow({
        where: { id: message.runId },
        include: RUN_INCLUDE,
      });

      // Rule 2: every material has an actual quantity (the plan prefilled it),
      // and every output yielded something. Both are also enforced below the
      // service; this is the refusal the operator sees.
      const unfilled = run.materials.filter(
        (material) => material.actualQty === null,
      );
      const empty = run.outputs.filter((output) =>
        output.goodQty.plus(output.rejectQty).lte(0),
      );
      if (
        run.materials.length === 0 ||
        run.outputs.length === 0 ||
        unfilled.length > 0 ||
        empty.length > 0
      ) {
        return {
          ok: false as const,
          reason: 'invalid_quantity' as const,
          itemIds: [
            ...unfilled.map((material) => material.materialItemId),
            ...empty.map((output) => output.itemId),
          ],
        };
      }

      const completedAt = new Date();
      const businessDate =
        message.businessDate === undefined
          ? run.businessDate
          : dateOnly(message.businessDate);
      await tx.productionRun.update({
        where: { id: run.id },
        data: {
          status: 'COMPLETED',
          inventoryStatus: 'PENDING',
          completedAt,
          businessDate,
          version: run.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      await tx.statusHistory.create({
        data: {
          entityType: 'ProductionRun',
          entityId: run.id,
          fromStatus: run.status,
          toStatus: 'COMPLETED',
          actorId: message.actor.userId,
        },
      });

      // The one transaction: the run's new state and its event commit
      // together (13-flows.md). inventory reads the weights, not the recipe.
      await this.publishCompleted(tx, run, message.actor.userId, completedAt);

      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  async cancel(message: RunCancelMessage): Promise<RunCancelResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked.status !== 'PLANNED' && locked.status !== 'IN_PROGRESS') {
        return { ok: false as const, reason: 'not_cancellable' as const };
      }
      await tx.productionRun.update({
        where: { id: message.runId },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: message.actor.userId,
          cancelReason: message.reason ?? null,
          version: locked.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      await tx.statusHistory.create({
        data: {
          entityType: 'ProductionRun',
          entityId: message.runId,
          fromStatus: locked.status,
          toStatus: 'CANCELLED',
          actorId: message.actor.userId,
          ...(message.reason === undefined ? {} : { reason: message.reason }),
        },
      });
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  /**
   * Rule 3: re-send a rejected run. The event id is new, the MOVEMENT keys are
   * not (`PRODUCTION_RUN:{runId}:{itemId}:{seq}`), so inventory applies only
   * what is still missing — a partial attempt from an interrupted consumer is
   * completed, not repeated.
   */
  async resend(message: RunResendMessage): Promise<RunResendResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (locked.status !== 'COMPLETED') {
        return { ok: false as const, reason: 'not_resendable' as const };
      }
      if (
        locked.inventoryStatus !== 'FAILED' &&
        locked.inventoryStatus !== 'PENDING'
      ) {
        // APPLIED needs no re-send; NOT_REQUIRED never had movements.
        return { ok: false as const, reason: 'not_resendable' as const };
      }

      const run = await tx.productionRun.findUniqueOrThrow({
        where: { id: message.runId },
        include: RUN_INCLUDE,
      });
      const occurredAt = new Date();
      await tx.productionRun.update({
        where: { id: run.id },
        data: {
          inventoryStatus: 'PENDING',
          inventoryError: null,
          version: run.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      await this.publishCompleted(tx, run, message.actor.userId, occurredAt);
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  /**
   * Rule 4: undo a completed run that inventory applied. The costs and the
   * quantities stay as they were; a second set of reversing movements (with
   * `reversalOfId`) is what changes the stock, so the history of the run is
   * never rewritten.
   */
  async reverse(message: RunReverseMessage): Promise<RunReverseResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockRun(tx, message.runId);
      if (locked === null) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (
        locked.status !== 'COMPLETED' ||
        locked.inventoryStatus !== 'APPLIED'
      ) {
        // Nothing is in stock to take back: a rejected run (FAILED) or one
        // that never completed cannot be "reversed".
        return { ok: false as const, reason: 'not_reversible' as const };
      }

      const reversedAt = new Date();
      await tx.productionRun.update({
        where: { id: message.runId },
        data: {
          status: 'REVERSED',
          version: locked.version + 1,
          updatedBy: message.actor.userId,
        },
      });
      await tx.statusHistory.create({
        data: {
          entityType: 'ProductionRun',
          entityId: message.runId,
          fromStatus: 'COMPLETED',
          toStatus: 'REVERSED',
          actorId: message.actor.userId,
          ...(message.reason === undefined ? {} : { reason: message.reason }),
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: PRODUCTION_RUN_REVERSED_EVENT,
          version: 1,
          producer: 'production',
          occurredAt: reversedAt.toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: { runId: message.runId },
        }),
        { aggregateType: 'ProductionRun', aggregateId: message.runId },
      );
      return { ok: true as const };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, run: await this.snapshot(message.runId) };
  }

  async get(message: RunGetMessage): Promise<RunGetResponse> {
    const run = await this.prisma.productionRun.findUnique({
      where: { id: message.runId },
      include: RUN_INCLUDE,
    });
    if (run === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, run: toSnapshot(run) };
  }

  async list(message: RunsListMessage): Promise<RunsListResponse> {
    const where: Prisma.ProductionRunWhereInput = {
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.inventoryStatus === undefined
        ? {}
        : { inventoryStatus: message.inventoryStatus }),
      ...(message.equipmentId === undefined
        ? {}
        : { equipmentId: message.equipmentId }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            businessDate: {
              ...(message.from === undefined
                ? {}
                : { gte: dateOnly(message.from) }),
              ...(message.to === undefined ? {} : { lte: dateOnly(message.to) }),
            },
          }),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.productionRun.count({ where }),
      this.prisma.productionRun.findMany({
        where,
        include: RUN_INCLUDE,
        orderBy: [{ businessDate: 'desc' }, { runNo: 'desc' }],
        skip: message.offset,
        take: message.limit,
      }),
    ]);
    return {
      ok: true,
      runs: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /**
   * Derives the run's plan from its outputs' recipes: the weights (rule 1) and
   * every material's planned quantity, waste included. The finished product's
   * unit comes from inventory, not from a material line.
   */
  private async plan(
    outputs: readonly RunOutputInput[],
  ): Promise<({ ok: true } & Plan) | PlanRefusal> {
    const bomIds = outputs.map((output) => output.bomId);
    const duplicates = bomIds.filter(
      (bomId, index) => bomIds.indexOf(bomId) !== index,
    );
    if (duplicates.length > 0) {
      return { ok: false, reason: 'duplicate_output', itemIds: duplicates };
    }

    const boms = await this.prisma.bom.findMany({
      where: { id: { in: bomIds } },
      include: { lines: true },
    });
    const byId = new Map(boms.map((bom) => [bom.id, bom]));
    const missing = bomIds.filter((bomId) => !byId.has(bomId));
    if (missing.length > 0) {
      return { ok: false, reason: 'recipe_not_found', itemIds: missing };
    }
    const inactive = boms
      .filter((bom) => bom.status !== 'ACTIVE')
      .map((bom) => bom.id);
    if (inactive.length > 0) {
      return { ok: false, reason: 'recipe_not_active', itemIds: inactive };
    }

    const plannedOutputs: PlannedOutput[] = [];
    const materials = new Map<string, PlannedMaterial>();

    for (const output of outputs) {
      const bom = byId.get(output.bomId)!;
      const product = await this.items.resolve(bom.itemId);
      if (product.ok === false) {
        return {
          ok: false,
          reason: 'unknown_item',
          itemIds: [bom.itemId],
        };
      }
      const rejectQty = output.rejectQty ?? '0';
      const weight = allocationWeight(
        output.goodQty,
        rejectQty,
        quantityPerUnitSum(bom.lines.map((line) => line.quantityPerUnit.toString())),
      );
      plannedOutputs.push({
        bomId: bom.id,
        itemId: bom.itemId,
        itemSku: bom.itemSku,
        itemName: bom.itemName,
        unitCode: product.item.unitCode,
        goodQty: output.goodQty,
        rejectQty,
        weight,
      });
      for (const line of bom.lines) {
        const quantity = plannedMaterialQuantity(
          line.quantityPerUnit.toString(),
          output.goodQty,
          rejectQty,
          line.wastePercent.toString(),
        );
        const existing = materials.get(line.materialItemId);
        const total =
          existing === undefined
            ? quantity
            : new Decimal(existing.plannedQty)
                .plus(quantity)
                .toDecimalPlaces(3)
                .toString();
        materials.set(line.materialItemId, {
          materialItemId: line.materialItemId,
          materialSku: line.materialSku,
          materialName: line.materialName,
          unitCode: line.unitCode,
          plannedQty: total,
        });
      }
    }

    return {
      ok: true,
      outputs: plannedOutputs,
      materials: [...materials.values()].sort((left, right) =>
        left.materialSku.localeCompare(right.materialSku),
      ),
    };
  }

  /** The operator's actual quantities, defaulted to the plan (rule 2). */
  private applyActuals(
    planned: readonly PlannedMaterial[],
    actuals: readonly RunMaterialInput[] | undefined,
  ):
    | {
        ok: true;
        materials: Array<PlannedMaterial & { actualQty: string }>;
      }
    | { ok: false; reason: 'unknown_material'; itemIds: string[] } {
    const overrides = new Map(
      (actuals ?? []).map((actual) => [actual.materialItemId, actual.actualQty]),
    );
    const plannedIds = new Set(planned.map((material) => material.materialItemId));
    const unknown = [...overrides.keys()].filter((id) => !plannedIds.has(id));
    if (unknown.length > 0) {
      return { ok: false, reason: 'unknown_material', itemIds: unknown };
    }
    return {
      ok: true,
      materials: planned.map((material) => ({
        ...material,
        actualQty: overrides.get(material.materialItemId) ?? material.plannedQty,
      })),
    };
  }

  /** The completion event's data, shared by completion and re-send. */
  private async publishCompleted(
    tx: Prisma.TransactionClient,
    run: RunWithLines,
    actorId: string,
    occurredAt: Date,
  ): Promise<void> {
    await this.outbox.add(
      tx,
      makeEventEnvelope({
        type: PRODUCTION_RUN_COMPLETED_EVENT,
        version: 1,
        producer: 'production',
        occurredAt: occurredAt.toISOString(),
        correlationId: newEventId(),
        actor: { userId: actorId },
        data: {
          runId: run.id,
          businessDate: isoDate(run.businessDate ?? occurredAt),
          materials: run.materials.map((material) => ({
            materialItemId: material.materialItemId,
            actualQty: material.actualQty.toString(),
          })),
          outputs: run.outputs.map((output) => ({
            itemId: output.itemId,
            goodQty: output.goodQty.toString(),
            rejectQty: output.rejectQty.toString(),
            allocationWeight:
              output.allocationWeight === null
                ? '0'
                : output.allocationWeight.toString(),
          })),
          extraCostBase: run.extraCostBase.toString(),
        },
      }),
      { aggregateType: 'ProductionRun', aggregateId: run.id },
    );
  }

  private async snapshot(runId: string): Promise<RunSnapshot> {
    const run = await this.prisma.productionRun.findUniqueOrThrow({
      where: { id: runId },
      include: RUN_INCLUDE,
    });
    return toSnapshot(run);
  }

  /** `SELECT ... FOR UPDATE` on the run row (the completion race). */
  private async lockRun(
    tx: Prisma.TransactionClient,
    runId: string,
  ): Promise<{
    version: number;
    status: 'PLANNED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'REVERSED';
    inventoryStatus: 'NOT_REQUIRED' | 'PENDING' | 'APPLIED' | 'FAILED';
  } | null> {
    const rows = await tx.$queryRawUnsafe<
      Array<{
        version: number;
        status: 'PLANNED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'REVERSED';
        inventory_status: 'NOT_REQUIRED' | 'PENDING' | 'APPLIED' | 'FAILED';
      }>
    >(
      'SELECT version, status, inventory_status FROM production_runs WHERE id = $1::uuid FOR UPDATE',
      runId,
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          version: row.version,
          status: row.status,
          inventoryStatus: row.inventory_status,
        };
  }
}
