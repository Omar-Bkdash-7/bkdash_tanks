import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { SuppliersService } from '../src/suppliers/suppliers.service.js';

const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M2.6 supplier CRUD: unique codes, the absent/null update convention, and
 * deactivation as the only "delete" (02-conventions.md).
 */
describe('suppliers (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let suppliers: SuppliersService;

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'procurement'],
      {
        cwd: repoRoot,
        env: { ...process.env, PROCUREMENT_DATABASE_URL: postgres.url },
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
    suppliers = new SuppliersService({ prisma });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('creates a supplier and records the actor', async () => {
    const response = await suppliers.create({
      actor: ACTOR,
      code: 'SUP-001',
      name: 'Al Noor Materials',
      contactName: 'Samir',
      phone: '+9647701234567',
      email: 'samir@example.com',
      defaultCurrency: 'USD',
      paymentTermsDays: 30,
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(response.supplier).toMatchObject({
      code: 'SUP-001',
      name: 'Al Noor Materials',
      contactName: 'Samir',
      defaultCurrency: 'USD',
      paymentTermsDays: 30,
      isActive: true,
    });
    const row = await prisma.supplier.findUniqueOrThrow({
      where: { id: response.supplier.supplierId },
    });
    expect(row.createdBy).toBe(ACTOR.userId);
  });

  it('refuses a duplicate code', async () => {
    await suppliers.create({ actor: ACTOR, code: 'SUP-DUP', name: 'First' });
    const duplicate = await suppliers.create({
      actor: ACTOR,
      code: 'SUP-DUP',
      name: 'Second',
    });
    expect(duplicate).toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('updates the fields it is given and clears with null', async () => {
    const created = await suppliers.create({
      actor: ACTOR,
      code: 'SUP-UPD',
      name: 'Before',
      contactName: 'Old contact',
      notes: 'keep me',
    });
    if (!created.ok) throw new Error('create failed');

    const updated = await suppliers.update({
      actor: ACTOR,
      supplierId: created.supplier.supplierId,
      name: 'After',
      contactName: null,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.supplier.name).toBe('After');
    expect(updated.supplier.contactName).toBeNull();
    expect(updated.supplier.notes).toBe('keep me');
  });

  it('answers not_found for an unknown supplier, and duplicate_code on a rename', async () => {
    const unknown = await suppliers.get({
      supplierId: '0190f0aa-0000-7000-8000-0000000000ff',
    });
    expect(unknown).toEqual({ ok: false, reason: 'not_found' });

    await suppliers.create({ actor: ACTOR, code: 'SUP-A', name: 'A' });
    const b = await suppliers.create({
      actor: ACTOR,
      code: 'SUP-B',
      name: 'B',
    });
    if (!b.ok) throw new Error('create failed');
    const rename = await suppliers.update({
      actor: ACTOR,
      supplierId: b.supplier.supplierId,
      code: 'SUP-A',
    });
    expect(rename).toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('deactivates idempotently and hides inactive suppliers from the list', async () => {
    const created = await suppliers.create({
      actor: ACTOR,
      code: 'SUP-OFF',
      name: 'Closing supplier',
    });
    if (!created.ok) throw new Error('create failed');
    const id = created.supplier.supplierId;

    const first = await suppliers.deactivate({ actor: ACTOR, supplierId: id });
    const second = await suppliers.deactivate({ actor: ACTOR, supplierId: id });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.supplier.isActive).toBe(false);

    const active = await suppliers.list({
      includeInactive: false,
      limit: 100,
      offset: 0,
    });
    expect(active.suppliers.map((supplier) => supplier.supplierId)).not.toContain(
      id,
    );

    const all = await suppliers.list({
      includeInactive: true,
      limit: 100,
      offset: 0,
    });
    const row = all.suppliers.find((supplier) => supplier.supplierId === id);
    expect(row?.isActive).toBe(false);
  });

  it('searches the code, the name and the contact, and counts the same set', async () => {
    await suppliers.create({
      actor: ACTOR,
      code: 'SUP-SEARCH-1',
      name: 'Unique Searchable Name',
      contactName: 'Zaid',
    });

    const byName = await suppliers.list({
      search: 'Searchable',
      includeInactive: false,
      limit: 100,
      offset: 0,
    });
    expect(byName.suppliers).toHaveLength(1);
    expect(byName.total).toBe(1);
    expect(byName.suppliers[0].code).toBe('SUP-SEARCH-1');

    const byContact = await suppliers.list({
      search: 'zaid',
      includeInactive: false,
      limit: 100,
      offset: 0,
    });
    expect(byContact.total).toBe(1);

    const paged = await suppliers.list({
      includeInactive: true,
      limit: 2,
      offset: 0,
    });
    expect(paged.suppliers).toHaveLength(2);
    expect(paged.total).toBeGreaterThan(2);
  });
});
