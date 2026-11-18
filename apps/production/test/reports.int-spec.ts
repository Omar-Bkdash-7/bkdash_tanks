import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ProductionReportsService } from '../src/reports/production-reports.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const PRODUCT = '0190f0aa-0000-7000-8000-0000000000e1';
const STEEL = '0190f0aa-0000-7000-8000-0000000000e2';

/**
 * M3.7 verification of the three reports: the waste report is the entered
 * difference (actual 120 against a plan of 100 is 20, i.e. 20%), the output
 * report sums good and rejected per item, and the fuel report groups by
 * equipment. A reversed run and a voided log are excluded, because they
 * describe production that was undone.
 */
describe('production reports (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let reports: ProductionReportsService;

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'production'],
      {
        cwd: repoRoot,
        env: { ...process.env, PRODUCTION_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(`migrate failed:\n${migrated.stdout}\n${migrated.stderr}`);
    }
    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    reports = new ProductionReportsService(prisma);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('reports waste, output and fuel for a period', async () => {
    const equipment = await prisma.equipment.create({
      data: { code: 'GEN-R', name: 'Generator R', type: 'GENERATOR', status: 'ACTIVE' },
    });
    const run = await prisma.productionRun.create({
      data: {
        runNo: 'PRD-2026-900001',
        status: 'COMPLETED',
        inventoryStatus: 'APPLIED',
        businessDate: new Date('2026-08-02T00:00:00Z'),
        equipmentId: equipment.id,
        materials: {
          create: [
            {
              materialItemId: STEEL,
              materialSku: 'STEEL',
              materialName: 'Steel',
              unitCode: 'KG',
              plannedQty: '100',
              actualQty: '120',
              unitCostBase: '2',
              totalCostBase: '240',
            },
          ],
        },
        outputs: {
          create: [
            {
              lineNo: 1,
              itemId: PRODUCT,
              itemSku: 'TANK',
              itemName: 'Tank',
              unitCode: 'PCS',
              goodQty: '8',
              rejectQty: '2',
              allocationWeight: '12',
              unitCostBase: '30',
              totalCostBase: '240',
            },
          ],
        },
      },
    });
    // Under the same period but undone: excluded from both reports.
    await prisma.productionRun.create({
      data: {
        runNo: 'PRD-2026-900002',
        status: 'REVERSED',
        businessDate: new Date('2026-08-03T00:00:00Z'),
        materials: {
          create: [
            {
              materialItemId: STEEL,
              materialSku: 'STEEL',
              materialName: 'Steel',
              unitCode: 'KG',
              plannedQty: '10',
              actualQty: '10',
            },
          ],
        },
      },
    });
    await prisma.fuelUsageLog.createMany({
      data: [
        {
          equipmentId: equipment.id,
          fuelItemId: '0190f0aa-0000-7000-8000-0000000000e3',
          fuelSku: 'DIESEL',
          fuelName: 'Diesel',
          unitCode: 'L',
          quantity: '10',
          businessDate: new Date('2026-08-02T00:00:00Z'),
          status: 'CONFIRMED',
          inventoryStatus: 'APPLIED',
          unitCostBase: '12.5',
          totalCostBase: '125',
        },
        {
          equipmentId: equipment.id,
          fuelItemId: '0190f0aa-0000-7000-8000-0000000000e3',
          fuelSku: 'DIESEL',
          fuelName: 'Diesel',
          unitCode: 'L',
          quantity: '5',
          businessDate: new Date('2026-08-03T00:00:00Z'),
          status: 'VOIDED',
          inventoryStatus: 'APPLIED',
          totalCostBase: '62.5',
        },
      ],
    });

    const waste = await reports.waste({ from: '2026-08-01', to: '2026-08-31' });
    expect(waste.rows).toHaveLength(1);
    expect(waste.rows[0]).toMatchObject({
      runId: run.id,
      materialSku: 'STEEL',
      plannedQty: '100',
      actualQty: '120',
      wasteQty: '20',
      wastePercent: '20',
    });
    expect(waste.totals).toEqual({
      plannedQty: '100',
      actualQty: '120',
      wasteQty: '20',
    });

    const output = await reports.output({ from: '2026-08-01', to: '2026-08-31' });
    expect(output.rows).toEqual([
      {
        itemId: PRODUCT,
        itemSku: 'TANK',
        itemName: 'Tank',
        unitCode: 'PCS',
        goodQty: '8',
        rejectQty: '2',
        runs: 1,
        totalCostBase: '240',
      },
    ]);
    expect(output.totals).toEqual({ goodQty: '8', rejectQty: '2' });

    const fuel = await reports.fuel({ from: '2026-08-01', to: '2026-08-31' });
    expect(fuel.rows).toHaveLength(1);
    expect(fuel.rows[0]).toMatchObject({
      equipmentId: equipment.id,
      equipmentCode: 'GEN-R',
      fuelSku: 'DIESEL',
      quantity: '10',
      totalCostBase: '125',
      logs: 1,
    });
    expect(fuel.totals).toEqual({ quantity: '10', totalCostBase: '125' });

    // Another period is another answer: no rows outside the bounds.
    const empty = await reports.output({ from: '2026-09-01', to: '2026-09-30' });
    expect(empty.rows).toEqual([]);
  });
});
