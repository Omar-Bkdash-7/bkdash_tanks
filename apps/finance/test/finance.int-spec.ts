import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { AccountsService } from '../src/accounts/accounts.service.js';
import { CategoriesService } from '../src/categories/categories.service.js';
import { ExpensesService } from '../src/expenses/expenses.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.5 verification of docs/tasks/m5.md (10-finance.md): an expense in a
 * currency different from its account's is refused, an account's balance is
 * `openingBalance` plus the sum of its ledger entries, and the partial unique
 * index keeps one default account per currency.
 *
 * The ledger is the second half of that: an expense writes one negative
 * `EXPENSE` entry, voiding writes its mirror (never an edited row), and the
 * computed balance is back where it started without any stored balance to
 * repair.
 */
describe('finance accounts, expenses and ledger (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accounts: AccountsService;
  let categories: CategoriesService;
  let expenses: ExpensesService;
  let postgres: StartedPostgres;
  const actor = { userId: randomUUID() };
  const state: { categoryId: string; sypAccountId: string; usdAccountId: string } =
    { categoryId: '', sypAccountId: '', usdAccountId: '' };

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
    categories = new CategoriesService(prisma);
    expenses = new ExpensesService(prisma);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function newAccount(
    code: string,
    currency: string,
    openingBalance: string,
    isDefault: boolean,
  ): Promise<string> {
    const created = await accounts.create({
      code,
      name: `Account ${code}`,
      type: 'CASH',
      currency,
      openingBalance,
      openingDate: '2026-11-01',
      isDefault,
      actor,
    });
    if (!created.ok) {
      throw new Error(`account ${code} was refused`);
    }
    return created.account.accountId;
  }

  it('creates categories and refuses a duplicate code', async () => {
    const created = await categories.create({
      code: 'FUEL',
      name: 'وقود',
      nameEn: 'Fuel',
      sortOrder: 10,
      actor,
    });
    if (!created.ok) {
      throw new Error('category refused');
    }
    state.categoryId = created.category.categoryId;
    expect(created.category.code).toBe('FUEL');

    await expect(
      categories.create({
        code: 'FUEL',
        name: 'Another fuel',
        sortOrder: 20,
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('records an expense as a negative EXPENSE ledger entry', async () => {
    state.sypAccountId = await newAccount('CASH-SYP', 'SYP', '1000', true);
    state.usdAccountId = await newAccount('CASH-USD', 'USD', '100', true);

    const created = await expenses.create({
      categoryId: state.categoryId,
      accountId: state.sypAccountId,
      description: 'Diesel for the generator',
      payee: 'Fuel station',
      amount: '250',
      currency: 'SYP',
      fxRate: '1',
      expenseDate: '2026-11-20',
      actor,
    });
    if (!created.ok) {
      throw new Error(`expense refused: ${created.reason}`);
    }

    expect(created.expense.docNo).toMatch(/^EXP-2026-\d{6}$/);
    expect(created.expense.amountBase).toBe('250');
    expect(created.expense.status).toBe('CONFIRMED');

    const entries = await prisma.ledgerEntry.findMany({
      where: { accountId: state.sypAccountId },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entryType: 'EXPENSE',
      currency: 'SYP',
      sourceType: 'Expense',
    });
    expect(entries[0]?.amount.toString()).toBe('-250');
    expect(entries[0]?.amountBase.toString()).toBe('-250');
  });

  it('computes the balance from the opening balance and the entries', async () => {
    const syp = await accounts.get({ accountId: state.sypAccountId });
    const usd = await accounts.get({ accountId: state.usdAccountId });
    if (!syp.ok || !usd.ok) {
      throw new Error('account missing');
    }

    // 1000 opening - 250 expense = 750; the other currency is untouched.
    expect(syp.account.balance).toBe('750');
    expect(usd.account.balance).toBe('100');
  });

  it('refuses an expense in a currency different from its account', async () => {
    await expect(
      expenses.create({
        categoryId: state.categoryId,
        accountId: state.sypAccountId,
        description: 'Paid in dollars from a lira cashbox',
        amount: '10',
        currency: 'USD',
        fxRate: '1',
        expenseDate: '2026-11-20',
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'currency_mismatch' });

    expect(
      await prisma.ledgerEntry.count({ where: { accountId: state.sypAccountId } }),
    ).toBe(1);
  });

  it('refuses an unknown category, an unknown account and an inactive account', async () => {
    const base = {
      categoryId: state.categoryId,
      accountId: state.sypAccountId,
      description: 'x',
      amount: '5',
      currency: 'SYP',
      fxRate: '1',
      expenseDate: '2026-11-20',
      actor,
    };

    await expect(
      expenses.create({ ...base, categoryId: randomUUID() }),
    ).resolves.toEqual({ ok: false, reason: 'unknown_category' });
    await expect(
      expenses.create({ ...base, accountId: randomUUID() }),
    ).resolves.toEqual({ ok: false, reason: 'unknown_account' });

    const usdId = state.usdAccountId;
    await accounts.update({ accountId: usdId, isActive: false, actor });
    await expect(
      expenses.create({ ...base, accountId: usdId, currency: 'USD' }),
    ).resolves.toEqual({ ok: false, reason: 'inactive_account' });
  });

  it('voids an expense with a reversing entry and refuses a second void', async () => {
    const created = await expenses.create({
      categoryId: state.categoryId,
      accountId: state.sypAccountId,
      description: 'Wrong fuel amount',
      amount: '250',
      currency: 'SYP',
      fxRate: '1',
      expenseDate: '2026-11-21',
      actor,
    });
    if (!created.ok) {
      throw new Error(`expense refused: ${created.reason}`);
    }

    const voided = await expenses.void({
      expenseId: created.expense.expenseId,
      reason: 'typed twice',
      actor,
    });
    if (!voided.ok) {
      throw new Error(`void refused: ${voided.reason}`);
    }
    expect(voided.expense.status).toBe('VOIDED');
    expect(voided.expense.voidedAt).not.toBeNull();

    const entries = await prisma.ledgerEntry.findMany({
      where: { accountId: state.sypAccountId },
      orderBy: { occurredAt: 'asc' },
    });
    // The first expense, this expense and its mirror: the void edits nothing.
    expect(entries).toHaveLength(3);
    const original = entries.find(
      (entry) =>
        entry.sourceId === created.expense.expenseId &&
        entry.reversalOfId === null,
    );
    const mirror = entries.find((entry) => entry.reversalOfId !== null);
    expect(mirror?.amount.toString()).toBe('250');
    expect(mirror?.reversalOfId).toBe(original?.id);

    // 1000 - 250 (fuel) - 250 (wrong) + 250 (reversal) = 750.
    const account = await accounts.get({ accountId: state.sypAccountId });
    expect(account.ok && account.account.balance).toBe('750');

    await expect(
      expenses.void({
        expenseId: created.expense.expenseId,
        reason: 'again',
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'already_voided' });
    expect(
      await prisma.ledgerEntry.count({ where: { accountId: state.sypAccountId } }),
    ).toBe(3);
  });

  it('keeps one default account per currency', async () => {
    const second = await newAccount('BANK-SYP', 'SYP', '0', true);

    const defaults = await prisma.financialAccount.findMany({
      where: { currency: 'SYP', isDefault: true },
      select: { id: true },
    });
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.id).toBe(second);

    // The rule is the database's, not the service's: a direct insert collides.
    await expect(
      prisma.financialAccount.create({
        data: {
          code: 'CASH-SYP-2',
          name: 'Second default',
          type: 'CASH',
          currency: 'SYP',
          openingDate: new Date('2026-11-01T00:00:00.000Z'),
          isDefault: true,
        },
      }),
    ).rejects.toThrow(/financial_accounts_one_default_per_currency/);
  });

  it('answers duplicate_code when creates with the same code race', async () => {
    // The insert IS the check: both requests reach the unique index, so the
    // loser must map the database conflict instead of surfacing a 500.
    const categoryAttempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        categories.create({
          code: 'RACE-CAT',
          name: 'Racing category',
          sortOrder: 99,
          actor,
        }),
      ),
    );
    expect(categoryAttempts.filter((result) => result.ok)).toHaveLength(1);
    expect(
      categoryAttempts.filter(
        (result) => !result.ok && result.reason === 'duplicate_code',
      ),
    ).toHaveLength(4);
    expect(
      await prisma.expenseCategory.count({ where: { code: 'RACE-CAT' } }),
    ).toBe(1);

    const accountAttempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        accounts.create({
          code: 'RACE-ACC',
          name: 'Racing account',
          type: 'CASH',
          currency: 'SYP',
          openingBalance: '0',
          openingDate: '2026-11-21',
          isDefault: false,
          actor,
        }),
      ),
    );
    expect(accountAttempts.filter((result) => result.ok)).toHaveLength(1);
    expect(
      accountAttempts.filter(
        (result) => !result.ok && result.reason === 'duplicate_code',
      ),
    ).toHaveLength(4);
    expect(
      await prisma.financialAccount.count({ where: { code: 'RACE-ACC' } }),
    ).toBe(1);
  });

  it('names a default-slot clash instead of calling it a duplicate code', async () => {
    // A concurrent create holds the currency's default slot uncommitted — the
    // exact state a second request is in when it reaches the partial index.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const holder = prisma.$transaction(async (tx) => {
      await tx.financialAccount.create({
        data: {
          code: 'HOLD-EUR',
          name: 'Held default',
          type: 'CASH',
          currency: 'EUR',
          openingDate: new Date('2026-11-01T00:00:00.000Z'),
          isDefault: true,
        },
      });
      locked();
      await gate;
    });

    await lockHeld;
    const racing = accounts.create({
      code: 'RACE-EUR',
      name: 'Racing default',
      type: 'CASH',
      currency: 'EUR',
      openingBalance: '0',
      openingDate: '2026-11-21',
      isDefault: true,
      actor,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await holder;

    // The code is unique; only the default slot was taken.
    await expect(racing).resolves.toEqual({
      ok: false,
      reason: 'duplicate_default',
    });
    expect(
      await prisma.financialAccount.count({ where: { code: 'RACE-EUR' } }),
    ).toBe(0);

    // A real code clash still says so.
    await expect(
      accounts.create({
        code: 'HOLD-EUR',
        name: 'Same code, other slot',
        type: 'CASH',
        currency: 'EUR',
        openingBalance: '0',
        openingDate: '2026-11-21',
        isDefault: false,
        actor,
      }),
    ).resolves.toEqual({ ok: false, reason: 'duplicate_code' });
  });

  it('refuses a non-positive expense amount in the database', async () => {
    await expect(
      prisma.expense.create({
        data: {
          docNo: 'EXP-2026-999999',
          categoryId: state.categoryId,
          accountId: state.sypAccountId,
          description: 'negative',
          amount: '-5',
          currency: 'SYP',
          fxRate: '1',
          amountBase: '-5',
          expenseDate: new Date('2026-11-21T00:00:00.000Z'),
        },
      }),
    ).rejects.toThrow(/expenses_amount_positive/);
  });
});
