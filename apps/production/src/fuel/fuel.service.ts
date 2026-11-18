import {
  PRODUCTION_FUEL_USAGE_RECORDED_EVENT,
  PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  makeEventEnvelope,
  newEventId,
  type FuelCreateMessage,
  type FuelCreateResponse,
  type FuelGetMessage,
  type FuelGetResponse,
  type FuelLogsListMessage,
  type FuelLogsListResponse,
  type FuelLogSnapshot,
  type FuelVoidMessage,
  type FuelVoidResponse,
} from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemsResolver } from '../boms/bom.service.js';

/**
 * Fuel usage logs of docs/design/07-production.md (M3.6).
 *
 * Fuel belongs to the EQUIPMENT: the generator serves the whole plant, so the
 * link to a run is optional and the cost is distributed over the period in
 * the reports. The log stores the fuel item's snapshot from inventory at
 * entry time, publishes `production.fuel-usage.recorded.v1`, and lets
 * inventory price the consumption (the average is inventory's, not ours).
 *
 * A log is never edited: a mistake is voided, which publishes
 * `production.fuel-usage.voided.v1` and makes inventory write the reversing
 * movement. A log whose consumption inventory never applied (FAILED, or never
 * required) is voided WITHOUT the event: there is nothing in the ledger to
 * take back.
 */
export const FUEL_LOG_INCLUDE = {
  equipment: { select: { code: true } },
} satisfies Prisma.FuelUsageLogInclude;

type FuelLogRow = Prisma.FuelUsageLogGetPayload<{
  include: typeof FUEL_LOG_INCLUDE;
}>;

function toSnapshot(row: FuelLogRow): FuelLogSnapshot {
  return {
    usageId: row.id,
    equipmentId: row.equipmentId,
    equipmentCode: row.equipment?.code ?? null,
    fuelItemId: row.fuelItemId,
    fuelSku: row.fuelSku,
    fuelName: row.fuelName,
    unitCode: row.unitCode,
    quantity: row.quantity.toString(),
    businessDate: row.businessDate.toISOString().slice(0, 10),
    runId: row.runId,
    hoursRun: row.hoursRun === null ? null : row.hoursRun.toString(),
    status: row.status,
    inventoryStatus: row.inventoryStatus,
    unitCostBase:
      row.unitCostBase === null ? null : row.unitCostBase.toString(),
    totalCostBase:
      row.totalCostBase === null ? null : row.totalCostBase.toString(),
    note: row.note,
    voidedAt: row.voidedAt === null ? null : row.voidedAt.toISOString(),
    voidedBy: row.voidedBy,
    voidReason: row.voidReason,
  };
}

export class FuelService {
  private readonly prisma: PrismaService;
  private readonly outbox: OutboxService;
  private readonly items: ItemsResolver;

  constructor(options: {
    prisma: PrismaService;
    outbox: OutboxService;
    items: ItemsResolver;
  }) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.items = options.items;
  }

  async create(message: FuelCreateMessage): Promise<FuelCreateResponse> {
    if (new Decimal(message.quantity).lte(0)) {
      return { ok: false, reason: 'invalid_quantity' };
    }

    const equipment = await this.prisma.equipment.findUnique({
      where: { id: message.equipmentId },
      select: { id: true },
    });
    if (equipment === null) {
      return {
        ok: false,
        reason: 'equipment_not_found',
        itemIds: [message.equipmentId],
      };
    }
    if (message.runId !== undefined) {
      const run = await this.prisma.productionRun.findUnique({
        where: { id: message.runId },
        select: { id: true },
      });
      if (run === null) {
        return {
          ok: false,
          reason: 'run_not_found',
          itemIds: [message.runId],
        };
      }
    }
    // The snapshot is inventory's: a fuel item that does not exist there
    // must never become a stock movement later.
    const fuel = await this.items.resolve(message.fuelItemId);
    if (fuel.ok === false) {
      return {
        ok: false,
        reason: 'fuel_item_not_found',
        itemIds: [message.fuelItemId],
      };
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const log = await tx.fuelUsageLog.create({
        data: {
          equipmentId: message.equipmentId,
          fuelItemId: message.fuelItemId,
          fuelSku: fuel.item.sku,
          fuelName: fuel.item.name,
          unitCode: fuel.item.unitCode,
          quantity: message.quantity,
          businessDate: new Date(`${message.businessDate}T00:00:00Z`),
          ...(message.runId === undefined ? {} : { runId: message.runId }),
          ...(message.hoursRun === undefined
            ? {}
            : { hoursRun: message.hoursRun }),
          ...(message.note === undefined ? {} : { note: message.note }),
          status: 'CONFIRMED',
          inventoryStatus: 'PENDING',
          createdBy: message.actor.userId,
        },
        include: FUEL_LOG_INCLUDE,
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: PRODUCTION_FUEL_USAGE_RECORDED_EVENT,
          version: 1,
          producer: 'production',
          occurredAt: new Date().toISOString(),
          correlationId: newEventId(),
          actor: { userId: message.actor.userId },
          data: {
            usageId: log.id,
            fuelItemId: log.fuelItemId,
            quantity: log.quantity.toString(),
            equipmentId: log.equipmentId,
            businessDate: log.businessDate.toISOString().slice(0, 10),
          },
        }),
        { aggregateType: 'FuelUsageLog', aggregateId: log.id },
      );
      return log;
    });

    return { ok: true, log: toSnapshot(created) };
  }

  async void(message: FuelVoidMessage): Promise<FuelVoidResponse> {
    const decision = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        Array<{
          status: 'CONFIRMED' | 'VOIDED';
          inventory_status: 'NOT_REQUIRED' | 'PENDING' | 'APPLIED' | 'FAILED';
        }>
      >(
        'SELECT status, inventory_status FROM fuel_usage_logs WHERE id = $1::uuid FOR UPDATE',
        message.usageId,
      );
      const row = rows[0];
      if (row === undefined) {
        return { ok: false as const, reason: 'not_found' as const };
      }
      if (row.status !== 'CONFIRMED' || row.inventory_status === 'PENDING') {
        // PENDING means inventory may still be applying it; voiding now could
        // race the consumption and leave a movement nobody reverses.
        return { ok: false as const, reason: 'not_voidable' as const };
      }

      const voidedAt = new Date();
      const updated = await tx.fuelUsageLog.update({
        where: { id: message.usageId },
        data: {
          status: 'VOIDED',
          voidedAt,
          voidedBy: message.actor.userId,
          voidReason: message.reason ?? null,
          updatedBy: message.actor.userId,
        },
        include: FUEL_LOG_INCLUDE,
      });

      if (row.inventory_status === 'APPLIED') {
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
            version: 1,
            producer: 'production',
            occurredAt: voidedAt.toISOString(),
            correlationId: newEventId(),
            actor: { userId: message.actor.userId },
            data: { usageId: message.usageId },
          }),
          { aggregateType: 'FuelUsageLog', aggregateId: message.usageId },
        );
      }
      return { ok: true as const, log: updated };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, log: toSnapshot(decision.log) };
  }

  async get(message: FuelGetMessage): Promise<FuelGetResponse> {
    const row = await this.prisma.fuelUsageLog.findUnique({
      where: { id: message.usageId },
      include: FUEL_LOG_INCLUDE,
    });
    if (row === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, log: toSnapshot(row) };
  }

  async list(message: FuelLogsListMessage): Promise<FuelLogsListResponse> {
    const where: Prisma.FuelUsageLogWhereInput = {
      ...(message.equipmentId === undefined
        ? {}
        : { equipmentId: message.equipmentId }),
      ...(message.runId === undefined ? {} : { runId: message.runId }),
      ...(message.status === undefined ? {} : { status: message.status }),
      ...(message.inventoryStatus === undefined
        ? {}
        : { inventoryStatus: message.inventoryStatus }),
      ...(message.from === undefined && message.to === undefined
        ? {}
        : {
            businessDate: {
              ...(message.from === undefined
                ? {}
                : { gte: new Date(`${message.from}T00:00:00Z`) }),
              ...(message.to === undefined
                ? {}
                : { lte: new Date(`${message.to}T00:00:00Z`) }),
            },
          }),
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.fuelUsageLog.count({ where }),
      this.prisma.fuelUsageLog.findMany({
        where,
        include: FUEL_LOG_INCLUDE,
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
        skip: message.offset,
        take: message.limit,
      }),
    ]);
    return {
      ok: true,
      logs: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
