import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M3.1 verification of docs/tasks/m3.md: the production migration applies to
 * an empty database, the invariants the design hands to SQL hold (a line
 * quantity is positive, an output yields something), and one product can have
 * exactly one ACTIVE recipe — the design's partial unique index.
 */
describe('production schema (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;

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
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates the domain and the shared structural tables', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const tables = rows.map((row) => row.table_name);
    for (const table of [
      'equipment',
      'boms',
      'bom_lines',
      'production_runs',
      'production_run_outputs',
      'production_run_materials',
      'fuel_usage_logs',
      'outbox_events',
      'processed_messages',
      'document_sequences',
      'status_history',
      'audit_trail',
      'idempotency_keys',
    ]) {
      expect(tables).toContain(table);
    }
  });

  const productId = '0190f0aa-0000-7000-8000-0000000000b1';

  function bom(version: number, status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED') {
    return {
      itemId: productId,
      itemSku: 'TANK-1000',
      itemName: 'Tank 1000 L',
      version,
      status,
    };
  }

  it('allows one ACTIVE recipe per product and rejects a second', async () => {
    await prisma.bom.create({ data: bom(1, 'ARCHIVED') });
    const active = await prisma.bom.create({ data: bom(2, 'ACTIVE') });
    expect(active.status).toBe('ACTIVE');

    // The partial unique index is what refuses this, not the service.
    const second = prisma.bom.create({ data: bom(3, 'ACTIVE') });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
    await expect(second).rejects.toThrow(/boms_one_active_per_item/);
  });

  it('keeps the same product on two DRAFT versions', async () => {
    const other = '0190f0aa-0000-7000-8000-0000000000b2';
    await prisma.bom.create({
      data: { ...bom(1, 'DRAFT'), itemId: other },
    });
    const draft = await prisma.bom.create({
      data: { ...bom(2, 'DRAFT'), itemId: other },
    });
    expect(draft.version).toBe(2);
  });

  it('rejects a non-positive recipe quantity in the database', async () => {
    const closed = await prisma.bom.create({ data: bom(4, 'DRAFT') });
    const line = (quantityPerUnit: string) => ({
      bomId: closed.id,
      materialItemId: '0190f0aa-0000-7000-8000-0000000000c1',
      materialSku: 'STEEL',
      materialName: 'Steel sheet',
      unitCode: 'KG',
      quantityPerUnit,
    });

    await expect(
      prisma.bomLine.create({ data: line('0') }),
    ).rejects.toThrow(/quantity_per_unit_positive/);

    const ok = await prisma.bomLine.create({ data: line('12.5') });
    expect(ok.quantityPerUnit.toString()).toBe('12.5');
  });

  it('rejects an output whose good and rejected quantities are both zero', async () => {
    const equipment = await prisma.equipment.create({
      data: { code: 'MOLD-1', name: 'Mold 1', type: 'MOLD' },
    });
    const run = await prisma.productionRun.create({
      data: { runNo: 'PRD-2026-000001', equipmentId: equipment.id },
    });

    await expect(
      prisma.productionRunOutput.create({
        data: {
          runId: run.id,
          lineNo: 1,
          itemId: productId,
          itemSku: 'TANK-1000',
          itemName: 'Tank 1000 L',
          unitCode: 'PCS',
          goodQty: '0',
          rejectQty: '0',
        },
      }),
    ).rejects.toThrow(/production_run_outputs_quantity_positive/);
  });
});
