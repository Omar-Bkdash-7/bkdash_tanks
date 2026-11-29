# ADR-004: Transactional Outbox, Idempotent Consumer and the RabbitMQ ≥ 4.3 Queue Policy (M0.8)

## Status

Accepted

## Context

M0.8 closes the reliability gap between a service's database and its broker:
domain events must commit **together with the state change that caused them**
(one-transaction rule, docs/design/13-flows.md), delivery over AMQP is
**at-least-once**, and consumers must apply each delivered event **exactly
once**. The task builds on M0.6's common tables (`outbox_events`,
`processed_messages` — `docs/design/03-common-tables.md`) and M0.7.1/2's
messaging (envelope contracts, topology, `EventPublisher` with confirms,
`EventConsumer` with retry/DLQ). The design sketch lives in
`docs/design/16-libs.md` ("outbox", "idempotent consumer"). During the
integration verification of this milestone we also discovered that **RabbitMQ
4.3 forbids the declaration style one of the M0.7.2 helpers used**, which is
recorded here because it constrains every future queue declaration in the
codebase.

## Decisions

### 1. `libs/outbox` is Prisma-free over the structural `RawSqlClient` / `RawSqlTransactionalClient`

Same precedent as the `SequencerClient` of `nextDocNo` (ADR-002 §7): the
library cannot import a per-service generated Prisma client, so it types the
few raw primitives it needs structurally —

```ts
interface RawSqlClient {
  $queryRawUnsafe(query, ...values): PromiseLike<Record<string, unknown>[]>;
  $executeRawUnsafe(query, ...values): PromiseLike<number>;
}
interface RawSqlTransactionalClient extends RawSqlClient {
  $transaction<R>(fn: (tx: RawSqlClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number }): Promise<R>;
}
```

The real `Prisma.TransactionClient` satisfies both interfaces, so services
hand in their own client (`prisma` as-is, or a narrower typed variant) — same
connection, same transaction. This keeps `libs/outbox` reusable by all eight
domain services with zero Prisma dependency.

### 2. `OutboxService.add(tx, event, scope)` — the one-transaction rule, fail-fast

- `add` runs **inside the caller's business transaction**: state change and
  outbox row commit atomically or not at all (the local-commit/broker-publish
  gap is closed by the worker, §3).
- **`scope` is required** `{ aggregateType, aggregateId }` — the columns are
  `NOT NULL` in `outbox_events`, so a caller who cannot name the aggregate has
  no business writing an event. Guards: aggregate type 1..40 chars (VarChar(40)),
  aggregate id a UUID; envelope validated by `eventEnvelopeSchema.parse`
  **before any SQL is executed** so a bad event can never commit.
- **Row `id` = event `id`** (the caller-settable column reserved in the schema,
  ADR-002 §2) — consumers dedupe on the message id naturally.
- `headers` JSON carries `{ correlationId, actor, causationId? }`
  (03-common-tables.md); the INSERT uses explicit casts
  (`$1::uuid … $6::jsonb $7::jsonb $8::timestamptz`) and insists the statement
  affected **exactly 1 row**.

### 3. `OutboxWorker` — one interactive transaction per batch, publish-with-confirm then mark

The worker polls (default **1 s**, first drain immediately; the sleep is
sliced ≤ 25 ms so `stop()` is snappy; `stop()` is graceful — it awaits the
in-flight drain; broken transactions (connection death) surface through
`onError` and polling continues). Each drain is one `$transaction`
(`maxWait: 5 s, timeout: 30 s` — the Prisma ITX ceiling for this lib):

```sql
SELECT id, type, version, payload, headers, occurred_at, attempts
FROM outbox_events
WHERE published_at IS NULL
  AND (next_attempt_at IS NULL OR next_attempt_at <= now())
ORDER BY occurred_at
LIMIT $1
FOR UPDATE SKIP LOCKED
```

per locked row: **publish → await broker confirm → `UPDATE … published_at =
now(), last_error = NULL`**; on failure the **same transaction** records
`attempts = attempts + 1`, `next_attempt_at = host clock + ladder[step]`,
`last_error = reason` and the loop moves on to the next row.

The load-bearing points:

- **Row locks are held across the broker round-trips by design.** That is what
  makes "two workers never publish the same row at once" true (`FOR UPDATE
  SKIP LOCKED` lets the competing worker skip rather than block — verified:
  24 rows, two workers, exactly 24 distinct deliveries). Batches stay **small**
  (default 50) to keep that window and the transaction bounded.
- **Publish before mark; a crash between the two is safe** — the unpublished
  row is picked up after restart and the double delivery is removed by the
  idempotent consumer (§4). At-least-once end to end, at-most-once at each
  consumer.
- **`attempts` counts failures** (a success does not increment), which keeps
  `attempts` a semantically clean "consecutive failures" counter for ops.
- Backoff ladder **5 s, 30 s, 5 min, 30 min, 2 h** indexed by
  `min(attempts, ladder.length - 1)` (clamped); test-configurable.
- `next_attempt_at` is computed from the **host clock**; the Postgres clock
  only filters due rows (`next_attempt_at <= now()`). A small host/DB clock
  skew therefore shifts retries by the skew only.
- Rows map back to envelopes through **explicit snake_case mapping** plus a
  full `eventEnvelopeSchema.parse` — the `producer` is the first segment of
  `type` (parseEventName). A corrupted row goes through the failure path
  (recorded in `last_error`) instead of killing the batch.
- The publisher is structural `{ publish(envelope): Promise<void> }` —
  M0.7.1's confirm-awaiting `EventPublisher` fits unchanged; the worker itself
  has no amqplib dependency.

### 4. `IdempotentConsumer` — dedupe insert and effect in one transaction

Extends `EventConsumer` (manual ack, prefetch 10, delay-queue retries, DLQ of
M0.7.2) and overrides `handleEnvelope` to run **one interactive transaction**
(15 s timeout default):

```sql
INSERT INTO processed_messages (consumer, message_id)
VALUES ($1::varchar, $2::uuid)
ON CONFLICT (consumer, message_id) DO NOTHING
```

- **0 rows affected ⇒ duplicate delivery**: skip the effect entirely and ack —
  never retried, never DLQed.
- **1 row affected ⇒ run the effect** (`apply(tx, envelope)`) in the *same*
  transaction. Commit publishes both the dedupe row and the effect atomically;
  a failure rolls **both** back, so the retry (M0.7.2's delay queues → DLQ
  machinery, inherited for free) arrives as a clean first application.
- The `consumerName` (e.g. `inventory-stock`) is part of the dedupe key and
  persisted in `processed_messages.consumer` (VarChar(80)); it is validated
  (1..80) at construction so a mismatch fails at boot, not at the first
  message.

### 5. RabbitMQ ≥ 4.3: transient non-exclusive queues are refused — all queues are durable or exclusive

While verifying M0.8's integration suite, **every RPC test of the M0.7.2
suite failed with 10 s timeouts**, and a minimal direct reply-to roundtrip
probe (outside testcontainers) failed the same way with:

```
Connection closed: 541 (INTERNAL-ERROR) with message
"INTERNAL_ERROR - Feature `transient_nonexcl_queues` is deprecated.
By default, this feature is not permitted anymore. …"
```

RabbitMQ 4.2 deprecates **transient (non-durable) non-exclusive queues** and
4.3 **closes the connection** that declares one. `RpcServer.serve` declared
`assertQueue(queue, { durable: false })` — which also contradicted
16-libs.md's own *"Queues are durable classic queues locally"*. Fixed to
`durable: true`; the RPC suite then passes (probe + 5 integration tests on the
real `rabbitmq:4.3-management-alpine`).

Rule for every future queue declaration in this repo: **durable or exclusive
— never a transient non-exclusive queue**. (Quorum queues stay optional
hardening per 16-libs.md.) Unchanged and verified: direct reply-to works as
documented on 4.3 with a durable request queue; the reply-to pseudo-queue
requires the client's consumer to be `noAck: true` and non-persistent
publishes.

## Consequences

- Domain services must **never publish domain events directly**: the business
  transaction calls `OutboxService.add(tx, event, scope)`; the worker publishes.
- Consumers that must apply exactly once extend `IdempotentConsumer` with a
  **stable consumerName** (changing it silently dedupes from scratch — treat
  it as part of the API surface).
- The poll transaction holds row locks across broker round-trips: keep batches
  small, one worker per service instance, and don't add slow work into the
  loop beyond publishing.
- `processed_messages` (and `outbox_events` without a retention job) grow
  unbounded — retention/cleanup is deferred to an ops milestone; the partial
  index keeps `outbox_events` scans cheap meanwhile.
- Every new queue (event queues, delay queues, DLQs, RPC queues) must be
  declared durable (or exclusive) — RabbitMQ 4.3 hard-fails otherwise.
- The M0.7.2 verification checkbox (7.2) ships un-checked in the spec file;
  its code and verification ride this milestone's gates.

## References

- `docs/design/16-libs.md` (outbox, idempotent consumer; "queues are durable classic queues")
- `docs/design/03-common-tables.md` (`outbox_events`, `processed_messages`)
- `docs/design/12-events.md` (envelope, retry policy, confirms)
- `docs/tasks/m0.md` (M0.8 scope), `docs/tasks/m0.8-verification.md` (real output)
- `docs/adr/002-prisma-pattern.md` §7 (structural client precedent), `docs/adr/003-libs-common-testing.md` (lib wiring)

---

**Date**: 2026-11-04
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
