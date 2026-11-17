import {
  type SupplierOpeningBalanceMessage,
  type SupplierOpeningBalanceResponse,
  type SupplierStatementEntry,
} from '@bkdash/contracts';
import { currencyOf, decimalOf, getMoneyConfiguration } from '@bkdash/money';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The go-live opening balance of 13-flows.md flow 5: one `OPENING_BALANCE`
 * entry per (supplier, currency) on the go-live business date — never a fake
 * invoice (02-conventions.md).
 *
 * Entering it late is allowed only when the caller says so
 * (`allowNonEmpty`): otherwise a ledger that already moved means the number
 * would be a correction, and corrections are reversing entries, not a second
 * opening. Exactly one opening per supplier and currency exists, enforced by
 * its `idempotencyKey`.
 */

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function businessDateOf(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

function assertCurrency(currency: string): void {
  const config = getMoneyConfiguration();
  if (
    currency !== config.baseCurrency &&
    currency !== config.secondaryCurrency
  ) {
    throw new Error(`invalid_currency: ${currency}`);
  }
  currencyOf(currency);
}

export function openingKey(supplierId: string, currency: string): string {
  return `OPENING:${supplierId}:${currency}`;
}

function toEntry(row: {
  id: string;
  entryType: SupplierStatementEntry['entryType'];
  amount: { toString(): string };
  fxRate: { toString(): string };
  baseAmount: { toString(): string };
  sourceType: string;
  sourceId: string | null;
  reversalOfId: string | null;
  businessDate: Date;
  occurredAt: Date;
  note: string | null;
}): SupplierStatementEntry {
  return {
    entryId: row.id,
    entryType: row.entryType,
    amount: row.amount.toString(),
    fxRate: row.fxRate.toString(),
    baseAmount: row.baseAmount.toString(),
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    reversalOfId: row.reversalOfId,
    businessDate: isoDate(row.businessDate),
    occurredAt: row.occurredAt.toISOString(),
    note: row.note,
  };
}

export class OpeningBalanceService {
  constructor(private readonly prisma: PrismaService) {}

  async open(
    message: SupplierOpeningBalanceMessage,
  ): Promise<SupplierOpeningBalanceResponse> {
    try {
      assertCurrency(message.currency);
    } catch {
      return { ok: false, reason: 'invalid_currency' };
    }
    const baseCurrency = getMoneyConfiguration().baseCurrency;
    let fxRate: string;
    if (message.currency === baseCurrency) {
      if (message.fxRate !== undefined && !decimalOf(message.fxRate).eq(1)) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
      fxRate = '1';
    } else {
      if (message.fxRate === undefined) {
        return { ok: false, reason: 'invalid_fx_rate' };
      }
      fxRate = message.fxRate;
    }

    const baseAmount = decimalOf(message.amount)
      .times(decimalOf(fxRate))
      .toDecimalPlaces(currencyOf(baseCurrency).decimals)
      .toString();

    const decision = await this.prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({
        where: { id: message.supplierId },
        select: { id: true },
      });
      if (supplier === null) {
        return { ok: false as const, reason: 'supplier_not_found' as const };
      }

      const existing = await tx.supplierLedgerEntry.findUnique({
        where: { idempotencyKey: openingKey(message.supplierId, message.currency) },
        select: { id: true },
      });
      if (existing !== null) {
        return { ok: false as const, reason: 'already_opened' as const };
      }

      if (message.allowNonEmpty !== true) {
        const entries = await tx.supplierLedgerEntry.count({
          where: { supplierId: message.supplierId, currency: message.currency },
        });
        if (entries > 0) {
          return { ok: false as const, reason: 'entries_exist' as const };
        }
      }

      const entry = await tx.supplierLedgerEntry.create({
        data: {
          supplierId: message.supplierId,
          currency: message.currency,
          amount: message.amount,
          fxRate,
          baseAmount,
          entryType: 'OPENING_BALANCE',
          sourceType: 'OpeningBalance',
          sourceId: null,
          businessDate: businessDateOf(message.businessDate),
          ...(message.note === undefined ? {} : { note: message.note }),
          createdBy: message.actor.userId,
          idempotencyKey: openingKey(message.supplierId, message.currency),
        },
      });
      return { ok: true as const, entry };
    });

    if (decision.ok === false) {
      return decision;
    }
    return { ok: true, entry: toEntry(decision.entry) };
  }
}
