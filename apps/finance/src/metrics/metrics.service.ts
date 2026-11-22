import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The metric keys of 10-finance.md `daily_metrics`.
 */
export const METRIC_KEYS = {
  salesInvoiced: 'sales.invoiced',
  salesReturned: 'sales.returned',
  salesCollected: 'sales.collected',
  salesCogs: 'sales.cogs',
  purchasesInvoiced: 'purchases.invoiced',
  purchasesPaid: 'purchases.paid',
  expensesTotal: 'expenses.total',
  wagesPaid: 'wages.paid',
  productionGoodUnits: 'production.good-units',
  productionRejectUnits: 'production.reject-units',
  /**
   * M5.9.1: the cost side of production, for the tank-cost report. Materials
   * are inventory's costed outputs (dimension = produced item); fuel is the
   * period's consumption value, spread over the units produced.
   */
  productionMaterialCost: 'production.material-cost',
  productionFuelCost: 'production.fuel-cost',
} as const;

export type MetricKey = (typeof METRIC_KEYS)[keyof typeof METRIC_KEYS];

/** One signed contribution to one projection row. */
export interface MetricFactInput {
  metricKey: MetricKey;
  dimension?: string;
  currency: string;
  amount: string;
  amountBase: string;
  count?: number;
  businessDate: Date;
  sourceService: string;
  sourceType: string;
  sourceId: string;
}

function keyOf(fact: MetricFactInput): string {
  return [
    'metric',
    fact.sourceType,
    fact.sourceId,
    fact.metricKey,
    fact.dimension ?? '',
  ].join(':');
}

const INSERT_FACT_SQL = `
  INSERT INTO "daily_metric_facts" (
    "id", "metric_key", "dimension", "currency", "amount", "amount_base",
    "count", "business_date", "source_service", "source_type", "source_id",
    "reversal_of_id", "idempotency_key"
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  ON CONFLICT ("idempotency_key") DO NOTHING
`;

/**
 * One journal insert, false when the fact was already counted. Raw SQL because
 * a caught `P2002` would leave the transaction aborted (25P02) — this is the
 * same claim-by-insert `processed_messages` uses.
 */
async function insertFact(
  tx: Prisma.TransactionClient,
  fact: {
    metricKey: string;
    dimension: string;
    currency: string;
    amount: string;
    amountBase: string;
    count: number;
    businessDate: Date;
    sourceService: string;
    sourceType: string;
    sourceId: string;
    reversalOfId?: string;
    idempotencyKey: string;
  },
): Promise<boolean> {
  const inserted = await tx.$executeRawUnsafe(
    INSERT_FACT_SQL,
    randomUUID(),
    fact.metricKey,
    fact.dimension,
    fact.currency,
    fact.amount,
    fact.amountBase,
    fact.count,
    fact.businessDate,
    fact.sourceService,
    fact.sourceType,
    fact.sourceId,
    fact.reversalOfId ?? null,
    fact.idempotencyKey,
  );
  return Number(inserted) === 1;
}

/**
 * Applies facts inside the caller's transaction (M5.8): the journal row and the
 * projection increment commit with `processed_messages`, so a crash between
 * them is impossible and a redelivery is a no-op twice over.
 *
 * A unique `idempotencyKey` hit means the fact is already counted — the
 * projection is not incremented again.
 */
export async function applyFacts(
  tx: Prisma.TransactionClient,
  facts: readonly MetricFactInput[],
): Promise<void> {
  for (const fact of facts) {
    const dimension = fact.dimension ?? '';
    const count = fact.count ?? 0;
    const inserted = await insertFact(tx, {
      metricKey: fact.metricKey,
      dimension,
      currency: fact.currency,
      amount: fact.amount,
      amountBase: fact.amountBase,
      count,
      businessDate: fact.businessDate,
      sourceService: fact.sourceService,
      sourceType: fact.sourceType,
      sourceId: fact.sourceId,
      idempotencyKey: keyOf(fact),
    });
    if (!inserted) continue;

    await tx.dailyMetric.upsert({
      where: {
        date_metricKey_dimension_currency: {
          date: fact.businessDate,
          metricKey: fact.metricKey,
          dimension,
          currency: fact.currency,
        },
      },
      create: {
        date: fact.businessDate,
        metricKey: fact.metricKey,
        dimension,
        currency: fact.currency,
        amount: fact.amount,
        amountBase: fact.amountBase,
        count,
      },
      update: {
        amount: { increment: fact.amount },
        amountBase: { increment: fact.amountBase },
        count: { increment: count },
      },
    });
  }
}

/**
 * Reverses every fact a document produced, by its source (M5.8): the
 * cancellation events carry no amounts, and the journal is what remembers them.
 * A cancellation that arrives before its confirmation has nothing to mirror
 * yet, which is a retry rather than a poison message.
 */
export async function reverseFacts(
  tx: Prisma.TransactionClient,
  sourceType: string,
  sourceId: string,
): Promise<void> {
  const originals = await tx.dailyMetricFact.findMany({
    where: { sourceType, sourceId, reversalOfId: null },
    orderBy: { createdAt: 'asc' },
  });
  if (originals.length === 0) {
    throw new Error(
      `finance metrics: nothing projected for ${sourceType} ${sourceId} to reverse`,
    );
  }

  for (const original of originals) {
    const amount = new Decimal(original.amount.toString()).negated().toFixed(2);
    const amountBase = new Decimal(original.amountBase.toString())
      .negated()
      .toFixed(2);
    const inserted = await insertFact(tx, {
      metricKey: original.metricKey,
      dimension: original.dimension,
      currency: original.currency,
      amount,
      amountBase,
      count: -original.count,
      businessDate: original.businessDate,
      sourceService: original.sourceService,
      sourceType: original.sourceType,
      sourceId: original.sourceId,
      reversalOfId: original.id,
      idempotencyKey: `metric-void:${original.id}`,
    });
    if (!inserted) continue;

    await tx.dailyMetric.upsert({
      where: {
        date_metricKey_dimension_currency: {
          date: original.businessDate,
          metricKey: original.metricKey,
          dimension: original.dimension,
          currency: original.currency,
        },
      },
      create: {
        date: original.businessDate,
        metricKey: original.metricKey,
        dimension: original.dimension,
        currency: original.currency,
        amount,
        amountBase,
        count: -original.count,
      },
      update: {
        amount: { increment: amount },
        amountBase: { increment: amountBase },
        count: { increment: -original.count },
      },
    });
  }
}

/**
 * Rebuilds the projection from its journal (M5.8): the consistency check and
 * the repair for a projection that was ever touched by hand. Facts are summed
 * per (date, key, dimension, currency), so a reversal's negative fact and the
 * original it mirrors cancel out exactly as they do in the live path.
 */
export class MetricsService {
  constructor(private readonly prisma: PrismaService) {}

  async rebuild(range: { from?: string; to?: string } = {}): Promise<{
    facts: number;
    rows: number;
  }> {
    const date =
      range.from === undefined && range.to === undefined
        ? undefined
        : {
            ...(range.from === undefined ? {} : { gte: day(range.from) }),
            ...(range.to === undefined ? {} : { lte: day(range.to) }),
          };

    return this.prisma.$transaction(async (tx) => {
      const facts = await tx.dailyMetricFact.findMany({
        where: date === undefined ? {} : { businessDate: date },
        orderBy: { createdAt: 'asc' },
      });

      const groups = new Map<
        string,
        {
          date: Date;
          metricKey: string;
          dimension: string;
          currency: string;
          amount: Decimal;
          amountBase: Decimal;
          count: number;
        }
      >();
      for (const fact of facts) {
        const key = [
          fact.businessDate.toISOString(),
          fact.metricKey,
          fact.dimension,
          fact.currency,
        ].join('|');
        const group = groups.get(key) ?? {
          date: fact.businessDate,
          metricKey: fact.metricKey,
          dimension: fact.dimension,
          currency: fact.currency,
          amount: new Decimal(0),
          amountBase: new Decimal(0),
          count: 0,
        };
        group.amount = group.amount.plus(fact.amount.toString());
        group.amountBase = group.amountBase.plus(fact.amountBase.toString());
        group.count += fact.count;
        groups.set(key, group);
      }

      await tx.dailyMetric.deleteMany({
        where: date === undefined ? {} : { date },
      });
      if (groups.size > 0) {
        await tx.dailyMetric.createMany({
          data: [...groups.values()].map((group) => ({
            date: group.date,
            metricKey: group.metricKey,
            dimension: group.dimension,
            currency: group.currency,
            amount: group.amount.toFixed(2),
            amountBase: group.amountBase.toFixed(2),
            count: group.count,
          })),
        });
      }

      return { facts: facts.length, rows: groups.size };
    });
  }
}

/** A `YYYY-MM-DD` business date as the UTC midnight the `date` column stores. */
function day(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}
