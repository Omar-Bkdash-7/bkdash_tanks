import type {
  ProductionFuelReportMessage,
  ProductionFuelReportResponse,
  ProductionOutputReportMessage,
  ProductionOutputReportResponse,
  ProductionWasteReportMessage,
  ProductionWasteReportResponse,
} from '@bkdash/contracts';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The three reports of docs/tasks/m3.md M3.7, over a business-date period:
 *
 * - **waste**: per run and material, `plannedQty` against `actualQty`. The
 *   difference is what the run consumed beyond (or under) its plan, which is
 *   the number the supervisor's entry actually produced — the report computes
 *   it, it does not ask for it.
 * - **output**: per item, the good and rejected quantities of the period and
 *   the cost the runs put into stock.
 * - **fuel**: per equipment and fuel item, the consumed quantity and its cost.
 *
 * Only COMPLETED runs and CONFIRMED logs are counted: a REVERSED run and a
 * VOIDED log describe production that was undone (07-production.md, M3.5/M3.6),
 * and including them would count the same diesel twice — once consumed and
 * once returned.
 *
 * Dates are inclusive `YYYY-MM-DD` bounds on `businessDate`.
 */
function dateOnly(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function period(message: { from: string; to: string }): {
  gte: Date;
  lte: Date;
} {
  return { gte: dateOnly(message.from), lte: dateOnly(message.to) };
}

export class ProductionReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async waste(
    message: ProductionWasteReportMessage,
  ): Promise<ProductionWasteReportResponse> {
    const where: Prisma.ProductionRunWhereInput = {
      status: 'COMPLETED',
      businessDate: period(message),
      ...(message.equipmentId === undefined
        ? {}
        : { equipmentId: message.equipmentId }),
      ...(message.itemId === undefined
        ? {}
        : { outputs: { some: { itemId: message.itemId } } }),
    };
    const runs = await this.prisma.productionRun.findMany({
      where,
      select: {
        id: true,
        runNo: true,
        businessDate: true,
        equipmentId: true,
        materials: {
          orderBy: { materialSku: 'asc' },
          select: {
            materialItemId: true,
            materialSku: true,
            materialName: true,
            unitCode: true,
            plannedQty: true,
            actualQty: true,
          },
        },
      },
      orderBy: [{ businessDate: 'asc' }, { runNo: 'asc' }],
    });

    let plannedTotal = new Decimal(0);
    let actualTotal = new Decimal(0);
    const rows = runs.flatMap((run) =>
      run.materials.map((material) => {
        const planned =
          material.plannedQty === null
            ? null
            : new Decimal(material.plannedQty.toString());
        const actual = new Decimal(material.actualQty.toString());
        const waste = planned === null ? null : actual.minus(planned);
        plannedTotal = plannedTotal.plus(planned ?? 0);
        actualTotal = actualTotal.plus(actual);
        return {
          runId: run.id,
          runNo: run.runNo,
          businessDate:
            run.businessDate === null
              ? null
              : run.businessDate.toISOString().slice(0, 10),
          equipmentId: run.equipmentId,
          materialItemId: material.materialItemId,
          materialSku: material.materialSku,
          materialName: material.materialName,
          unitCode: material.unitCode,
          plannedQty: planned === null ? null : planned.toString(),
          actualQty: actual.toString(),
          wasteQty: waste === null ? null : waste.toString(),
          wastePercent:
            waste === null || planned === null || planned.isZero()
              ? null
              : waste.dividedBy(planned).times(100).toDecimalPlaces(2).toString(),
        };
      }),
    );

    return {
      ok: true,
      from: message.from,
      to: message.to,
      rows,
      totals: {
        plannedQty: plannedTotal.toDecimalPlaces(3).toString(),
        actualQty: actualTotal.toDecimalPlaces(3).toString(),
        wasteQty: actualTotal.minus(plannedTotal).toDecimalPlaces(3).toString(),
      },
    };
  }

  async output(
    message: ProductionOutputReportMessage,
  ): Promise<ProductionOutputReportResponse> {
    const runs = await this.prisma.productionRun.findMany({
      where: {
        status: 'COMPLETED',
        businessDate: period(message),
        ...(message.equipmentId === undefined
          ? {}
          : { equipmentId: message.equipmentId }),
      },
      select: {
        outputs: {
          select: {
            itemId: true,
            itemSku: true,
            itemName: true,
            unitCode: true,
            goodQty: true,
            rejectQty: true,
            totalCostBase: true,
          },
        },
      },
    });

    const byItem = new Map<
      string,
      {
        itemSku: string;
        itemName: string;
        unitCode: string;
        goodQty: Decimal;
        rejectQty: Decimal;
        runs: number;
        totalCostBase: Decimal;
      }
    >();
    for (const run of runs) {
      for (const output of run.outputs) {
        const row = byItem.get(output.itemId) ?? {
          itemSku: output.itemSku,
          itemName: output.itemName,
          unitCode: output.unitCode,
          goodQty: new Decimal(0),
          rejectQty: new Decimal(0),
          runs: 0,
          totalCostBase: new Decimal(0),
        };
        row.goodQty = row.goodQty.plus(output.goodQty.toString());
        row.rejectQty = row.rejectQty.plus(output.rejectQty.toString());
        row.runs += 1;
        row.totalCostBase = row.totalCostBase.plus(
          output.totalCostBase?.toString() ?? 0,
        );
        byItem.set(output.itemId, row);
      }
    }

    const rows = [...byItem.entries()]
      .map(([itemId, row]) => ({
        itemId,
        itemSku: row.itemSku,
        itemName: row.itemName,
        unitCode: row.unitCode,
        goodQty: row.goodQty.toDecimalPlaces(3).toString(),
        rejectQty: row.rejectQty.toDecimalPlaces(3).toString(),
        runs: row.runs,
        totalCostBase: row.totalCostBase.toDecimalPlaces(4).toString(),
      }))
      .sort((left, right) => left.itemSku.localeCompare(right.itemSku));

    return {
      ok: true,
      from: message.from,
      to: message.to,
      rows,
      totals: {
        goodQty: rows
          .reduce((sum, row) => sum.plus(row.goodQty), new Decimal(0))
          .toDecimalPlaces(3)
          .toString(),
        rejectQty: rows
          .reduce((sum, row) => sum.plus(row.rejectQty), new Decimal(0))
          .toDecimalPlaces(3)
          .toString(),
      },
    };
  }

  async fuel(
    message: ProductionFuelReportMessage,
  ): Promise<ProductionFuelReportResponse> {
    const logs = await this.prisma.fuelUsageLog.findMany({
      where: {
        status: 'CONFIRMED',
        businessDate: period(message),
        ...(message.equipmentId === undefined
          ? {}
          : { equipmentId: message.equipmentId }),
      },
      select: {
        equipmentId: true,
        fuelItemId: true,
        fuelSku: true,
        unitCode: true,
        quantity: true,
        totalCostBase: true,
        equipment: { select: { code: true, name: true } },
      },
    });

    const byKey = new Map<
      string,
      {
        equipmentId: string;
        equipmentCode: string | null;
        equipmentName: string | null;
        fuelItemId: string;
        fuelSku: string;
        unitCode: string;
        quantity: Decimal;
        totalCostBase: Decimal;
        logs: number;
      }
    >();
    for (const log of logs) {
      const key = `${log.equipmentId}:${log.fuelItemId}`;
      const row = byKey.get(key) ?? {
        equipmentId: log.equipmentId,
        equipmentCode: log.equipment?.code ?? null,
        equipmentName: log.equipment?.name ?? null,
        fuelItemId: log.fuelItemId,
        fuelSku: log.fuelSku,
        unitCode: log.unitCode,
        quantity: new Decimal(0),
        totalCostBase: new Decimal(0),
        logs: 0,
      };
      row.quantity = row.quantity.plus(log.quantity.toString());
      row.totalCostBase = row.totalCostBase.plus(
        log.totalCostBase?.toString() ?? 0,
      );
      row.logs += 1;
      byKey.set(key, row);
    }

    const rows = [...byKey.values()]
      .map((row) => ({
        equipmentId: row.equipmentId,
        equipmentCode: row.equipmentCode,
        equipmentName: row.equipmentName,
        fuelItemId: row.fuelItemId,
        fuelSku: row.fuelSku,
        unitCode: row.unitCode,
        quantity: row.quantity.toDecimalPlaces(3).toString(),
        totalCostBase: row.totalCostBase.toDecimalPlaces(4).toString(),
        logs: row.logs,
      }))
      .sort((left, right) =>
        `${left.equipmentCode ?? ''}`.localeCompare(
          `${right.equipmentCode ?? ''}`,
        ) || left.fuelSku.localeCompare(right.fuelSku),
      );

    return {
      ok: true,
      from: message.from,
      to: message.to,
      rows,
      totals: {
        quantity: rows
          .reduce((sum, row) => sum.plus(row.quantity), new Decimal(0))
          .toDecimalPlaces(3)
          .toString(),
        totalCostBase: rows
          .reduce((sum, row) => sum.plus(row.totalCostBase), new Decimal(0))
          .toDecimalPlaces(4)
          .toString(),
      },
    };
  }
}
