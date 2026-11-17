import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { EquipmentService } from '../src/equipment/equipment.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M3.1: equipment CRUD over the generated schema. Codes are unique, retire
 * hides a machine from the default list without deleting it, and an absent
 * update field is unchanged while an explicit null clears it.
 */
describe('equipment (integration)', () => {
  let app: INestApplication;
  let postgres: StartedPostgres;
  let service: EquipmentService;

  const actor = { userId: '0190f0aa-0000-7000-8000-000000000001' };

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
    service = new EquipmentService({ prisma: app.get(PrismaService) });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates equipment and refuses a duplicate code', async () => {
    const created = await service.create({
      actor,
      code: 'GEN-01',
      name: 'Generator 1',
      type: 'GENERATOR',
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    expect(created.equipment.status).toBe('ACTIVE');
    expect(created.equipment.defaultFuelItemId).toBeNull();

    const duplicate = await service.create({
      actor,
      code: 'GEN-01',
      name: 'Generator one',
      type: 'GENERATOR',
    });
    expect(duplicate).toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('updates fields, clears notes with an explicit null and answers not_found', async () => {
    const created = await service.create({
      actor,
      code: 'MOLD-01',
      name: 'Mold one',
      type: 'MOLD',
      notes: 'installed 2019',
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }

    const updated = await service.update({
      actor,
      equipmentId: created.equipment.equipmentId,
      status: 'MAINTENANCE',
      notes: null,
    });
    if (!updated.ok) {
      throw new Error(`update failed: ${updated.reason}`);
    }
    expect(updated.equipment.status).toBe('MAINTENANCE');
    expect(updated.equipment.notes).toBeNull();
    expect(updated.equipment.name).toBe('Mold one');

    const missing = await service.update({
      actor,
      equipmentId: '0190f0aa-0000-7000-8000-0000000000ff',
      name: 'Ghost',
    });
    expect(missing).toEqual({ ok: false, reason: 'not_found' });
  });

  it('hides retired equipment from the default list', async () => {
    const created = await service.create({
      actor,
      code: 'VEH-01',
      name: 'Truck one',
      type: 'VEHICLE',
    });
    if (!created.ok) {
      throw new Error(`create failed: ${created.reason}`);
    }
    await service.update({
      actor,
      equipmentId: created.equipment.equipmentId,
      status: 'RETIRED',
    });

    const active = await service.list({
      includeRetired: false,
      limit: 50,
      offset: 0,
    });
    expect(active.equipment.map((row) => row.code)).not.toContain('VEH-01');

    const all = await service.list({
      includeRetired: true,
      limit: 50,
      offset: 0,
    });
    expect(all.equipment.map((row) => row.code)).toContain('VEH-01');

    const filtered = await service.list({
      type: 'GENERATOR',
      includeRetired: false,
      limit: 50,
      offset: 0,
    });
    expect(filtered.equipment.map((row) => row.code)).toEqual(['GEN-01']);
  });

  it('answers not_found for an unknown id', async () => {
    expect(
      await service.get({
        equipmentId: '0190f0aa-0000-7000-8000-0000000000fe',
      }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});
