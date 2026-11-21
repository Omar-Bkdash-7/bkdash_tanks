import type {
  FinanceAccountCreateMessage,
  FinanceAccountCreateResponse,
  FinanceAccountGetMessage,
  FinanceAccountGetResponse,
  FinanceAccountUpdateMessage,
  FinanceAccountUpdateResponse,
  FinanceAccountsListMessage,
  FinanceAccountsListResponse,
  FinancialAccountSnapshot,
} from '@bkdash/contracts';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { recordAudit } from '../audit/audit-trail.js';

/** `date` columns are days, and UTC midnight is how the rest of the repo reads them. */
export function dayValue(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function dayText(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * WHICH unique index a `P2002` came from. The insert is the check, so the loser
 * has to report the conflict the caller can act on — and an account has two
 * unique rules: its `code`, and the partial index that keeps ONE default per
 * currency. Reporting the default clash as `duplicate_code` would send an
 * operator hunting for a code that is unique.
 *
 * The shape is duck-typed because the generated client is per-service and its
 * error classes are not shared: Postgres names the constraint in `meta`, and
 * Prisma also passes the offending columns as `meta.target`.
 */
export type UniqueViolation = 'code' | 'default';

export function uniqueViolation(error: unknown): UniqueViolation | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    (error as { code?: unknown }).code !== 'P2002'
  ) {
    return null;
  }

  const meta = (error as { meta?: unknown }).meta;
  const record =
    typeof meta === 'object' && meta !== null
      ? (meta as {
          target?: unknown;
          constraint?: unknown;
          driverAdapterError?: {
            cause?: {
              constraint?: { index?: unknown };
              originalMessage?: unknown;
            };
          };
        })
      : {};

  const target = record.target;
  const fields = Array.isArray(target)
    ? target.map(String)
    : typeof target === 'string'
      ? [target]
      : [];

  // The pg driver adapter (Prisma 7) reports the violated index by name under
  // `meta.driverAdapterError.cause`; the classic Prisma shape reports columns in
  // `meta.target`. Read both, so the mapping survives either.
  const cause = record.driverAdapterError?.cause;
  const index =
    typeof cause?.constraint?.index === 'string'
      ? cause.constraint.index
      : '';
  const constraint =
    typeof record.constraint === 'string' ? record.constraint : index;
  const message = [
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : '',
    typeof cause?.originalMessage === 'string' ? cause.originalMessage : '',
  ].join(' ');

  if (
    constraint.includes('one_default') ||
    message.includes('one_default_per_currency') ||
    (fields.includes('currency') && !fields.includes('code'))
  ) {
    return 'default';
  }
  if (
    fields.includes('code') ||
    constraint.includes('_code_key') ||
    message.includes('fields: (`code`)')
  ) {
    return 'code';
  }
  return null;
}

/**
 * Cashboxes and bank accounts (M5.5, `financial_accounts` of 10-finance.md).
 *
 * The balance is never a column: it is `openingBalance` + the sum of the
 * account's ledger entries (rule 1). That is why an expense only has to write
 * its entry — the balance follows, and a reversed entry reverses it without a
 * second bookkeeping path to keep in step.
 *
 * One default per currency is a partial unique index in the migration. Setting
 * an account as the default clears the currency's previous one in the same
 * transaction, so an operator chooses a default instead of colliding with it.
 */
export class AccountsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One insert, no read-then-check: `code` is unique in the database, and the
   * constraint is the claim (M5.5b). A concurrent request with the same code
   * loses it and answers `duplicate_code` instead of a 500 from a raw P2002.
   */
  async create(
    message: FinanceAccountCreateMessage,
  ): Promise<FinanceAccountCreateResponse> {
    let row: AccountRow;
    try {
      row = await this.prisma.$transaction(async (tx) => {
        if (message.isDefault) {
          await tx.financialAccount.updateMany({
            where: { currency: message.currency, isDefault: true },
            data: { isDefault: false, updatedBy: message.actor.userId },
          });
        }

        const created = await tx.financialAccount.create({
          data: {
            code: message.code,
            name: message.name,
            type: message.type,
            currency: message.currency,
            openingBalance: message.openingBalance,
            openingDate: dayValue(message.openingDate),
            isDefault: message.isDefault,
            createdBy: message.actor.userId,
            updatedBy: message.actor.userId,
          },
        });

        await recordAudit(tx, {
          entityType: 'FinancialAccount',
          entityId: created.id,
          action: 'CREATE',
          changes: {
            code: [null, created.code],
            type: [null, created.type],
            currency: [null, created.currency],
            openingBalance: [null, created.openingBalance.toString()],
            isDefault: [null, created.isDefault],
          },
          actorId: message.actor.userId,
        });

        return created;
      });
    } catch (error) {
      const violation = uniqueViolation(error);
      if (violation === 'code') {
        return { ok: false, reason: 'duplicate_code' };
      }
      if (violation === 'default') {
        // Another default for this currency won the race: the code is fine, the
        // default slot is taken. Choosing a default is `accounts.update`.
        return { ok: false, reason: 'duplicate_default' };
      }
      throw error;
    }

    return {
      ok: true,
      account: toSnapshot(row, new Decimal(row.openingBalance.toString())),
    };
  }

  async update(
    message: FinanceAccountUpdateMessage,
  ): Promise<FinanceAccountUpdateResponse> {
    const existing = await this.prisma.financialAccount.findUnique({
      where: { id: message.accountId },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    const row = await this.prisma.$transaction(async (tx) => {
      if (message.isDefault === true) {
        // The currency's previous default steps aside; the partial unique index
        // then holds without the caller having to know it exists.
        await tx.financialAccount.updateMany({
          where: {
            currency: existing.currency,
            isDefault: true,
            id: { not: existing.id },
          },
          data: { isDefault: false, updatedBy: message.actor.userId },
        });
      }

      const updated = await tx.financialAccount.update({
        where: { id: existing.id },
        data: {
          ...(message.name === undefined ? {} : { name: message.name }),
          ...(message.isDefault === undefined
            ? {}
            : { isDefault: message.isDefault }),
          ...(message.isActive === undefined
            ? {}
            : { isActive: message.isActive }),
          updatedBy: message.actor.userId,
        },
      });

      const changes: Record<string, [unknown, unknown]> = {};
      if (message.name !== undefined) {
        changes['name'] = [existing.name, updated.name];
      }
      if (message.isDefault !== undefined) {
        changes['isDefault'] = [existing.isDefault, updated.isDefault];
      }
      if (message.isActive !== undefined) {
        changes['isActive'] = [existing.isActive, updated.isActive];
      }
      if (Object.keys(changes).length > 0) {
        await recordAudit(tx, {
          entityType: 'FinancialAccount',
          entityId: updated.id,
          action: 'UPDATE',
          changes,
          actorId: message.actor.userId,
        });
      }

      return updated;
    });

    return { ok: true, account: await this.snapshot(row) };
  }

  async get(message: FinanceAccountGetMessage): Promise<FinanceAccountGetResponse> {
    const row = await this.prisma.financialAccount.findUnique({
      where: { id: message.accountId },
    });
    if (row === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, account: await this.snapshot(row) };
  }

  async list(
    message: FinanceAccountsListMessage,
  ): Promise<FinanceAccountsListResponse> {
    const where: Prisma.FinancialAccountWhereInput = {
      ...(message.currency === undefined ? {} : { currency: message.currency }),
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.isActive === undefined ? {} : { isActive: message.isActive }),
    };

    const [rows, total, sums] = await this.prisma.$transaction([
      this.prisma.financialAccount.findMany({
        where,
        orderBy: [{ currency: 'asc' }, { code: 'asc' }],
        take: message.limit,
        skip: message.offset,
      }),
      this.prisma.financialAccount.count({ where }),
      this.prisma.ledgerEntry.groupBy({
        by: ['accountId'],
        where: { accountId: { in: await this.idsOf(where) } },
        _sum: { amount: true },
      }),
    ]);

    const sumById = new Map<string, Decimal>();
    for (const row of sums) {
      sumById.set(
        row.accountId,
        new Decimal(row._sum.amount?.toString() ?? '0'),
      );
    }

    return {
      ok: true,
      accounts: rows.map((row) =>
        toSnapshot(row, sumById.get(row.id) ?? new Decimal(0)),
      ),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }

  /** The ids the page's filter selects, for the balance aggregate. */
  private async idsOf(
    where: Prisma.FinancialAccountWhereInput,
  ): Promise<string[]> {
    const rows = await this.prisma.financialAccount.findMany({
      where,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  private async snapshot(
    row: Prisma.FinancialAccountGetPayload<object>,
  ): Promise<FinancialAccountSnapshot> {
    const sum = await this.prisma.ledgerEntry.aggregate({
      where: { accountId: row.id },
      _sum: { amount: true },
    });
    return toSnapshot(row, new Decimal(sum._sum.amount?.toString() ?? '0'));
  }
}

type AccountRow = Prisma.FinancialAccountGetPayload<object>;

/** A snapshot with its computed balance (10-finance.md rule 1). */
export function toSnapshot(
  row: AccountRow,
  entrySum: Decimal,
): FinancialAccountSnapshot {
  const balance = new Decimal(row.openingBalance.toString()).plus(entrySum);
  return {
    accountId: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    currency: row.currency,
    openingBalance: row.openingBalance.toString(),
    openingDate: dayText(row.openingDate),
    isDefault: row.isDefault,
    isActive: row.isActive,
    balance: balance.toString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
