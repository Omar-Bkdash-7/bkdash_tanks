/**
 * Minimal structural database clients for `libs/outbox`
 * (docs/design/16-libs.md, the `nextDocNo` rule of ADR-002: shared libraries
 * cannot depend on a per-service generated Prisma client, so every call site
 * is narrowed to raw unsafe queries through the CALLER's client).
 *
 * `PrismaService` and the interactive transactions of `prisma.$transaction`
 * both satisfy these interfaces structurally; test doubles implement them by
 * hand.
 */

/** Non-transactional raw-SQL surface (reads/writes through the caller). */
export interface RawSqlClient {
  $queryRawUnsafe(
    query: string,
    ...values: unknown[]
  ): PromiseLike<Array<Record<string, unknown>>>;
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>;
}

/**
 * Client that can open interactive transactions. The callback receives a
 * transaction-scoped {@link RawSqlClient}; options are forwarded to the
 * real client (Prisma accepts `timeout`/`maxWait` there).
 */
export interface RawSqlTransactionalClient extends RawSqlClient {
  $transaction<R>(
    fn: (tx: RawSqlClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
}
