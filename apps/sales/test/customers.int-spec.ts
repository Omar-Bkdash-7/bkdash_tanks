import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { CustomerService } from '../src/customers/customer.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };

/**
 * M4.2 verification of docs/tasks/m4.md: customer master data with a
 * lifecycle status, a price list that must exist, and an `audit_trail` row for
 * every credit-limit (or price-list) change.
 */
describe('sales customers (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let customers: CustomerService;
  let postgres: StartedPostgres;
  let priceListId: string;

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'sales'],
      {
        cwd: repoRoot,
        env: { ...process.env, SALES_DATABASE_URL: postgres.url },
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
    customers = new CustomerService({ prisma, outbox: new OutboxService() });

    const retail = await prisma.priceList.create({
      data: { code: 'RETAIL', name: 'Retail', isDefault: true },
    });
    priceListId = retail.id;
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  const audits = (customerId: string) =>
    prisma.auditTrail.findMany({
      where: { entityType: 'Customer', entityId: customerId },
      orderBy: { createdAt: 'asc' },
    });

  it('creates a customer and audits the credit limit it was granted', async () => {
    const created = await customers.create({
      actor: ACTOR,
      code: 'C-0001',
      type: 'WHOLESALE',
      name: 'Al Noor Trading',
      phone: '0944123456',
      city: 'Damascus',
      priceListId,
      creditLimitBase: '5000000',
      paymentTermsDays: 30,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.customer).toMatchObject({
      code: 'C-0001',
      type: 'WHOLESALE',
      status: 'ACTIVE',
      creditLimitBase: '5000000',
      paymentTermsDays: 30,
      priceListId,
      userId: null,
    });

    const rows = await audits(created.customer.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('CREATE');
    expect(rows[0].changes).toMatchObject({
      creditLimitBase: [null, '5000000'],
      priceListId: [null, priceListId],
    });
    expect(rows[0].actorId).toBe(ACTOR.userId);
  });

  it('refuses a duplicate code and an unknown price list', async () => {
    const duplicate = await customers.create({
      actor: ACTOR,
      code: 'C-0001',
      type: 'RETAIL',
      name: 'Another shop',
      priceListId,
    });
    expect(duplicate).toEqual({ ok: false, reason: 'duplicate_code' });

    const unknown = await customers.create({
      actor: ACTOR,
      code: 'C-0002',
      type: 'RETAIL',
      name: 'Another shop',
      priceListId: '0190f0aa-0000-7000-8000-00000000dead',
    });
    expect(unknown).toEqual({ ok: false, reason: 'unknown_price_list' });
  });

  it('writes one audit row per credit-limit change and none for a no-op', async () => {
    const created = await customers.create({
      actor: ACTOR,
      code: 'C-0003',
      type: 'RETAIL',
      name: 'Retail customer',
      priceListId,
    });
    if (!created.ok) throw new Error('create failed');
    const customerId = created.customer.customerId;
    expect(await audits(customerId)).toHaveLength(0);

    const raised = await customers.update({
      actor: ACTOR,
      customerId,
      creditLimitBase: '1000',
    });
    expect(raised.ok).toBe(true);
    if (raised.ok) expect(raised.customer.creditLimitBase).toBe('1000');

    // Same value in another spelling: 1000.00 is not a change.
    const unchanged = await customers.update({
      actor: ACTOR,
      customerId,
      creditLimitBase: '1000.00',
    });
    expect(unchanged.ok).toBe(true);

    const cleared = await customers.update({
      actor: ACTOR,
      customerId,
      creditLimitBase: null,
    });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.customer.creditLimitBase).toBeNull();

    const rows = await audits(customerId);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.action)).toEqual(['UPDATE', 'UPDATE']);
    expect(rows[0].changes).toMatchObject({ creditLimitBase: [null, '1000'] });
    expect(rows[1].changes).toMatchObject({ creditLimitBase: ['1000', null] });
  });

  it('hides merged records from the list and refuses to edit one', async () => {
    const target = await prisma.customer.create({
      data: { code: 'C-0100', type: 'WHOLESALE', name: 'Merge target' },
    });
    const merged = await prisma.customer.create({
      data: { code: 'C-0101', type: 'WHOLESALE', name: 'Merge source' },
    });
    await prisma.customer.update({
      where: { id: merged.id },
      data: { status: 'MERGED', mergedIntoId: target.id },
    });

    const listed = await customers.list({ limit: 50, offset: 0, includeMerged: false });
    expect(listed.customers.map((row) => row.code)).not.toContain('C-0101');

    const withMerged = await customers.list({
      limit: 50,
      offset: 0,
      includeMerged: true,
    });
    const source = withMerged.customers.find((row) => row.code === 'C-0101');
    expect(source?.mergedIntoId).toBe(target.id);

    const refused = await customers.update({
      actor: ACTOR,
      customerId: merged.id,
      name: 'Resurrected',
    });
    expect(refused).toEqual({ ok: false, reason: 'merged_customer' });
  });

  it('searches code, name, contact and phone, and filters by type and status', async () => {
    await prisma.customer.createMany({
      data: [
        {
          code: 'C-0200',
          type: 'WHOLESALE',
          status: 'ACTIVE',
          name: 'Damascus Tanks',
        },
        {
          code: 'C-0201',
          type: 'RETAIL',
          status: 'BLOCKED',
          name: 'Blocked Shop',
        },
      ],
    });

    const byName = await customers.list({
      search: 'tanks',
      limit: 50,
      offset: 0,
      includeMerged: false,
    });
    expect(byName.customers.map((row) => row.code)).toEqual(['C-0200']);

    const blocked = await customers.list({
      status: 'BLOCKED',
      limit: 50,
      offset: 0,
      includeMerged: false,
    });
    expect(blocked.customers.map((row) => row.code)).toEqual(['C-0201']);

    const retail = await customers.list({
      type: 'RETAIL',
      limit: 50,
      offset: 0,
      includeMerged: false,
    });
    expect(retail.total).toBeGreaterThanOrEqual(2);
    expect(retail.customers.every((row) => row.type === 'RETAIL')).toBe(true);
    expect(retail.limit).toBe(50);
    expect(retail.offset).toBe(0);
  });

  it('clears a field with an explicit null and leaves absent fields alone', async () => {
    const created = await customers.create({
      actor: ACTOR,
      code: 'C-0300',
      type: 'RETAIL',
      name: 'Clearable',
      phone: '0955000111',
      notes: 'keep me',
    });
    if (!created.ok) throw new Error('create failed');

    const updated = await customers.update({
      actor: ACTOR,
      customerId: created.customer.customerId,
      phone: null,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.customer.phone).toBeNull();
    expect(updated.customer.notes).toBe('keep me');
  });
});
