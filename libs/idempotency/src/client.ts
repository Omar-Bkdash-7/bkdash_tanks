/**
 * Minimal structural database client for `libs/idempotency` — the raw-SQL
 * narrowing of ADR-002 / ADR-004 (shared libraries cannot import a
 * per-service generated Prisma client, so every call site goes through the
 * CALLER's client). `PrismaService` satisfies it structurally; test doubles
 * implement it by hand.
 */
export interface IdempotencyStoreClient {
  $queryRawUnsafe(
    query: string,
    ...values: unknown[]
  ): PromiseLike<Array<Record<string, unknown>>>;
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>;
}
