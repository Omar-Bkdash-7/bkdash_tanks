/**
 * Document number sequences (docs/design/03-common-tables.md).
 *
 * `document_sequences(scope, period)` holds the last issued number. The first
 * number is 1, rows are created on demand, and a rolled-back transaction leaves
 * no gap.
 *
 * The helper goes through the CALLER's transaction client as a raw upsert with
 * `RETURNING`, so concurrency is serialized by the row lock taken on the
 * `(scope, period)` unique conflict. Libraries cannot depend on a per-service
 * generated Prisma client, so `tx` is a minimal structural interface. Declared
 * non-generically (plain method returning rows) so both the real client and
 * test doubles satisfy it.
 */
export interface SequencerClient {
  $queryRawUnsafe(
    query: string,
    ...values: unknown[]
  ): PromiseLike<Array<Record<string, unknown>>>;
}

const NEXT_DOC_NO_SQL = `
INSERT INTO document_sequences (scope, period, next_value)
VALUES ($1, $2, 1)
ON CONFLICT (scope, period)
DO UPDATE SET next_value = document_sequences.next_value + 1
RETURNING next_value
`.trim();

interface NextValueRow {
  next_value: string | number | bigint;
}

/**
 * Atomically allocates and returns the next sequence value for
 * `(scope, period)` according to the caller's transaction. The first value is
 * 1; concurrent callers receive strictly successive values up to the row lock.
 */
export async function nextDocNo(
  tx: SequencerClient,
  scope: string,
  period: number,
): Promise<number> {
  const rows = await tx.$queryRawUnsafe(
    NEXT_DOC_NO_SQL,
    scope,
    period,
  );

  const raw = rows[0]?.['next_value'] as NextValueRow['next_value'] | undefined;
  if (raw === undefined) {
    throw new Error(
      `document_sequences: upsert for (${scope}, ${period}) returned no row`,
    );
  }

  const value = BigInt(raw);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      `document_sequences: next value ${value.toString()} exceeds the safe integer range`,
    );
  }
  return Number(value);
}

/**
 * Formats a sequence value into a document number: `INV-2026-000001`
 * (`scope`, `period` year, six-digit zero-padded sequence).
 */
export function formatDocNo(scope: string, period: number, value: number): string {
  return `${scope}-${period}-${String(value).padStart(6, '0')}`;
}
