import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FINANCE_EXCHANGE_RATE_UPDATED_EVENT } from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AccountsService } from '../src/accounts/accounts.service.js';
import { RatesService } from '../src/rates/rates.service.js';
import { TransfersService } from '../src/transfers/transfers.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.6 verification of docs/tasks/m5.md (10-finance.md `exchange_rates`,
 * `account_transfers`): exchanging 100 secondary into base at 15000 lowers the
 * secondary account, raises the base account by 1,500,000 and records both
 * entries; a new rate is published for the gateway; voiding writes the two
 * reversing entries.
 *
 * The rate rule is what makes the exchange unambiguous: a rate is BASE per one
 * unit of the non-base currency, so exactly one side of a cross-currency
 * transfer must be in the base currency.
 */
describe('finance exchange rates and transfers (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accounts: AccountsService;
  let rates: RatesService;
  let transfers: TransfersService;
  let postgres: StartedPostgres;
  const actor = { userId: randomUUID() };
  const actorId = actor.userId;
  const state: { usdAccountId: string; sypAccountId: string; eurAccountId: string } =
    { usdAccountId: '', sypAccountId: '', eurAccountId: '' };

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'finance'],
      {
        cwd: repoRoot,
        env: { ...process.env, FINANCE_DATABASE_URL: postgres.url },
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
    accounts = new AccountsService(prisma);
    rates = new RatesService(prisma, {
      baseCurrency: 'SYP',
      outbox: new OutboxService(),
    });
    transfers = new TransfersService(prisma, { baseCurrency: 'SYP' });
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function newAccount(
    code: string,
    currency: string,
    openingBalance: string,
  ): Promise<string> {
    const created = await accounts.create({
      code,
      name: `Account ${code}`,
      type: 'CASH',
      currency,
      openingBalance,
      openingDate: '2026-11-01',
      isDefault: false,
      actor,
    });
    if (!created.ok) {
      throw new Error(`account ${code} was refused`);
    }
    return created.account.accountId;
  }

  async function balanceOf(accountId: string): Promise<string> {
    const account = await accounts.get({ accountId });
    if (!account.ok) {
      throw new Error('account missing');
    }
    return account.account.balance;
  }

  it('stores a rate, publishes it once, and refuses the base currency', async () => {
    const set = await rates.set({
      currency: 'USD',
      rate: '15000',
      effectiveAt: '2026-11-01T00:00:00.000Z',
      actor,
    });
    if (!set.ok) {
      throw new Error(`rate refused: ${set.reason}`);
    }
    expect(set.rate).toMatchObject({ currency: 'USD', rate: '15000' });

    const current = await rates.current({});
    expect(current.baseCurrency).toBe('SYP');
    expect(current.rates).toHaveLength(1);
    expect(current.rates[0]).toMatchObject({ currency: 'USD', rate: '15000' });

    const events = await prisma.outboxEvent.findMany({
      where: { type: FINANCE_EXCHANGE_RATE_UPDATED_EVENT },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.aggregateType).toBe('ExchangeRate');
    // `payload` is the event's data, published under the event type above.
    expect(events[0]?.payload).toMatchObject({
      currency: 'USD',
      rate: '15000',
      effectiveAt: '2026-11-01T00:00:00.000Z',
    });

    await expect(
      rates.set({ currency: 'SYP', rate: '1', actor }),
    ).resolves.toEqual({ ok: false, reason: 'base_currency' });
  });

  it('exchanges 100 USD into base at 15000 and records both entries', async () => {
    state.usdAccountId = await newAccount('CASH-USD', 'USD', '100');
    state.sypAccountId = await newAccount('CASH-SYP', 'SYP', '0');

    const created = await transfers.create({
      fromAccountId: state.usdAccountId,
      toAccountId: state.sypAccountId,
      fromAmount: '100',
      transferDate: '2026-11-20',
      note: 'Exchange to lira',
      actor,
    });
    if (!created.ok) {
      throw new Error(`transfer refused: ${created.reason}`);
    }

    expect(created.transfer).toMatchObject({
      docNo: expect.stringMatching(/^TRF-2026-\d{6}$/) as unknown,
      fromCurrency: 'USD',
      toCurrency: 'SYP',
      fromAmount: '100',
      toAmount: '1500000',
      fxRate: '15000',
      status: 'CONFIRMED',
    });

    expect(await balanceOf(state.usdAccountId)).toBe('0');
    expect(await balanceOf(state.sypAccountId)).toBe('1500000');

    const entries = await prisma.ledgerEntry.findMany({
      where: {
        sourceType: 'AccountTransfer',
        sourceId: created.transfer.transferId,
        reversalOfId: null,
      },
      orderBy: { amount: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ entryType: 'TRANSFER', currency: 'USD' });
    expect(entries[0]?.amount.toString()).toBe('-100');
    expect(entries[0]?.amountBase.toString()).toBe('-1500000');
    expect(entries[1]).toMatchObject({ entryType: 'TRANSFER', currency: 'SYP' });
    expect(entries[1]?.amount.toString()).toBe('1500000');
    expect(entries[1]?.amountBase.toString()).toBe('1500000');
  });

  it('derives the second amount in the other direction', async () => {
    const exchange = await transfers.create({
      fromAccountId: state.sypAccountId,
      toAccountId: state.usdAccountId,
      fromAmount: '150000',
      transferDate: '2026-11-21',
      actor,
    });
    if (!exchange.ok) {
      throw new Error(`transfer refused: ${exchange.reason}`);
    }
    expect(exchange.transfer.toAmount).toBe('10');
    expect(exchange.transfer.fxRate).toBe('15000');

    expect(await balanceOf(state.sypAccountId)).toBe('1350000');
    expect(await balanceOf(state.usdAccountId)).toBe('10');
  });

  it('voids a transfer with two reversing entries and refuses a second void', async () => {
    const created = await transfers.create({
      fromAccountId: state.usdAccountId,
      toAccountId: state.sypAccountId,
      fromAmount: '10',
      transferDate: '2026-11-21',
      actor,
    });
    if (!created.ok) {
      throw new Error(`transfer refused: ${created.reason}`);
    }

    const voided = await transfers.void({
      transferId: created.transfer.transferId,
      reason: 'wrong direction',
      actor,
    });
    if (!voided.ok) {
      throw new Error(`void refused: ${voided.reason}`);
    }
    expect(voided.transfer.status).toBe('VOIDED');

    // Back to where it was before this transfer.
    expect(await balanceOf(state.usdAccountId)).toBe('10');
    expect(await balanceOf(state.sypAccountId)).toBe('1350000');

    const mirrors = await prisma.ledgerEntry.findMany({
      where: {
        sourceType: 'AccountTransfer',
        sourceId: created.transfer.transferId,
        reversalOfId: { not: null },
      },
    });
    expect(mirrors).toHaveLength(2);
    expect(mirrors.map((entry) => entry.amount.toString()).sort()).toEqual([
      '-150000',
      '10',
    ]);

    await expect(
      transfers.void({
        transferId: created.transfer.transferId,
        reason: 'again',
        actor: { userId: actorId },
      }),
    ).resolves.toEqual({ ok: false, reason: 'already_voided' });
    expect(
      await prisma.ledgerEntry.count({
        where: { sourceType: 'AccountTransfer', sourceId: created.transfer.transferId },
      }),
    ).toBe(4);
  });

  it('moves money one for one between two accounts of one currency', async () => {
    const otherSyp = await newAccount('BANK-SYP', 'SYP', '0');

    const before = await balanceOf(state.sypAccountId);
    const created = await transfers.create({
      fromAccountId: state.sypAccountId,
      toAccountId: otherSyp,
      fromAmount: '500',
      transferDate: '2026-11-21',
      actor,
    });
    if (!created.ok) {
      throw new Error(`transfer refused: ${created.reason}`);
    }
    expect(created.transfer).toMatchObject({
      fromAmount: '500',
      toAmount: '500',
      fxRate: '1',
    });
    expect(await balanceOf(otherSyp)).toBe('500');
    expect(await balanceOf(state.sypAccountId)).toBe(
      (Number(before) - 500).toString(),
    );
  });

  it('refuses two secondary currencies and a missing rate', async () => {
    state.eurAccountId = await newAccount('CASH-EUR', 'EUR', '50');

    await expect(
      transfers.create({
        fromAccountId: state.usdAccountId,
        toAccountId: state.eurAccountId,
        fromAmount: '10',
        transferDate: '2026-11-21',
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'unsupported_currency' });

    await expect(
      transfers.create({
        fromAccountId: state.eurAccountId,
        toAccountId: state.sypAccountId,
        fromAmount: '10',
        transferDate: '2026-11-21',
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'missing_rate' });

    // The same exchange with an explicit rate needs no stored one.
    const explicit = await transfers.create({
      fromAccountId: state.eurAccountId,
      toAccountId: state.sypAccountId,
      fromAmount: '10',
      fxRate: '12000',
      transferDate: '2026-11-21',
      actor,
    });
    if (!explicit.ok) {
      throw new Error(`transfer refused: ${explicit.reason}`);
    }
    expect(explicit.transfer.toAmount).toBe('120000');
  });
});
