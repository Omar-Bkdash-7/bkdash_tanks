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
const NO_CUSTOMER = '0190f0aa-0000-7000-8000-00000000d002';
const ZERO_USER = '0190f0aa-0000-7000-8000-00000000d003';
const BALANCE_USER = '0190f0aa-0000-7000-8000-00000000d004';
const ORDER_USER = '0190f0aa-0000-7000-8000-00000000d005';
const BOTH_USER = '0190f0aa-0000-7000-8000-00000000d006';

/**
 * P0.8: the sales half of account deletion. The gateway only forwards the
 * answer; the ledger and the order table decide it here.
 */
describe('sales customer deletion check (P0.8)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let customers: CustomerService;
  let postgres: StartedPostgres;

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
      throw new Error(`prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`);
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    customers = new CustomerService({ prisma, outbox: new OutboxService() });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function customer(userId: string): Promise<string> {
    const row = await prisma.customer.create({
      data: {
        code: `DEL-${userId.slice(-4)}`,
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Delete Me',
        userId,
      },
    });
    return row.id;
  }

  async function ledger(
    customerId: string,
    entries: Array<{ currency: string; amount: string; key: string }>,
  ): Promise<void> {
    await prisma.customerLedgerEntry.createMany({
      data: entries.map((entry) => ({
        customerId,
        currency: entry.currency,
        amount: entry.amount,
        fxRate: '1',
        baseAmount: entry.amount,
        entryType: 'ADJUSTMENT',
        sourceType: 'test',
        businessDate: new Date('2026-12-01T00:00:00Z'),
        idempotencyKey: entry.key,
      })),
    });
  }

  async function order(customerId: string, status: 'REQUESTED' | 'INVOICED'): Promise<void> {
    await prisma.salesOrder.create({
      data: {
        orderNo: `SO-2026-${Math.floor(Math.random() * 900000 + 100000)}`,
        customerId,
        status,
        source: 'CUSTOMER_APP',
        currency: 'SYP',
        fxRate: '1',
        orderDate: new Date('2026-12-01T00:00:00Z'),
        deliveryMethod: 'PICKUP',
        subtotal: '0',
        total: '0',
        totalBase: '0',
      },
    });
  }

  it('allows a user with no customer record', async () => {
    await expect(customers.deletionCheck({ userId: NO_CUSTOMER })).resolves.toEqual({
      ok: true,
      customerId: null,
    });
  });

  it('allows a zero balance in every currency and no open order', async () => {
    const customerId = await customer(ZERO_USER);
    await ledger(customerId, [
      { currency: 'SYP', amount: '100', key: 'zero-syp-1' },
      { currency: 'SYP', amount: '-100', key: 'zero-syp-2' },
      { currency: 'USD', amount: '0', key: 'zero-usd-1' },
    ]);
    await order(customerId, 'INVOICED');

    await expect(customers.deletionCheck({ userId: ZERO_USER })).resolves.toEqual({
      ok: true,
      customerId,
    });
  });

  it('refuses a non-zero balance and names the currencies', async () => {
    const customerId = await customer(BALANCE_USER);
    await ledger(customerId, [
      { currency: 'SYP', amount: '100', key: 'bal-syp-1' },
      { currency: 'SYP', amount: '-100', key: 'bal-syp-2' },
      { currency: 'USD', amount: '12.50', key: 'bal-usd-1' },
    ]);

    await expect(customers.deletionCheck({ userId: BALANCE_USER })).resolves.toEqual({
      ok: false,
      reason: 'balance_not_zero',
      balances: [{ currency: 'USD', amount: '12.5' }],
      openOrders: 0,
    });
  });

  it('refuses while an order is still moving', async () => {
    const customerId = await customer(ORDER_USER);
    await order(customerId, 'REQUESTED');

    await expect(customers.deletionCheck({ userId: ORDER_USER })).resolves.toEqual({
      ok: false,
      reason: 'open_orders',
      balances: [],
      openOrders: 1,
    });
  });

  it('answers the balance first when both blockers hold', async () => {
    const customerId = await customer(BOTH_USER);
    await ledger(customerId, [{ currency: 'SYP', amount: '5', key: 'both-syp-1' }]);
    await order(customerId, 'REQUESTED');

    const answer = await customers.deletionCheck({ userId: BOTH_USER });
    expect(answer).toMatchObject({
      ok: false,
      reason: 'balance_not_zero',
      openOrders: 1,
    });
  });
});
