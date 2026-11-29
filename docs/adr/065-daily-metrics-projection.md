# ADR-065 — Daily metrics: project from a journal, never from the projection

- Status: Accepted
- Date: 2026-11-21
- Context: M5.8 (`docs/tasks/m5.md`), `docs/design/10-finance.md`
  (`daily_metrics`), `docs/design/12-events.md`, ADR-064

## Context

M5.8 turns events into the rows the M5.9 reports read. Four of the events are
money with amounts (`sales.payment.received`, `procurement.supplier-payment.recorded`,
`hr.wage.paid`, the invoices); two are reversals that carry an ID and nothing
else (`sales.invoice.cancelled`, `procurement.purchase-invoice.cancelled`,
`production.run.reversed`); and the task also asks for a command that rebuilds
the projection from scratch. A projection updated by increment cannot be
reversed without knowing what was incremented, and cannot be rebuilt without
knowing every contribution — so the projection alone cannot be the source.

## Decision

1. **A journal beside the projection.** `daily_metric_facts` stores each
   contribution with its source (`sourceType`, `sourceId`), its metrics
   (`metricKey`, `dimension`, `currency`), its signed amounts and its own
   `idempotencyKey`. `daily_metrics` is the running sum, upserted in the same
   transaction. The journal is the truth; the projection is a cache that M5.9
   reads.
2. **Cancellations reverse their document's facts.** The cancel events carry no
   amounts, so the consumer reads the journal by source and writes a negative
   mirror (`reversalOfId`, key `metric-void:<fact id>`). A cancellation that
   arrives before its confirmation has nothing to mirror and is retried, not
   DLQ'd.
3. **Claims are inserts, not caught errors.** Both the ledger entry and the
   metric fact are inserted with `INSERT … ON CONFLICT (idempotency_key) DO
   NOTHING` and the row count decides whether to increment. Catching `P2002`
   inside the transaction is unusable: Postgres aborts the transaction (`25P02`)
   and every following statement fails. This is the same claim `processed_messages`
   already makes.
4. **Rebuild = re-aggregate the journal.** `finance.metrics.rebuild` (optional
   date range) deletes the projection rows of the range and recreates them from
   the journal's sums, so a projection touched by hand, or a consumer that died
   mid-way, is repaired to what the facts say — and the check that the two agree
   is the rebuild itself.
5. **`wages.paid` is the net wage, not the advance.** `hr.advance.paid` books a
   `ADVANCE_PAYMENT` ledger entry (cash out) but no `wages.paid` fact: counting
   the advance as a wage would count the same money twice in profit, and the
   payroll already subtracts it from the net.
6. **The dimensions are the ones the events can name.** Expenses use the
   category code; production uses the output `itemId`, because production's
   event carries no SKU and inventory owns that mapping. Money metrics in the
   base currency are stored under the base currency; `sales.returned` is one of
   them (the event only carries `totalBase`).
7. **One consumer per queue, not two.** finance consumes the same queues for
   the ledger and the metrics: two consumers of one queue would each receive
   half the messages. The M5.7 `LedgerConsumer` became `FinanceEventsConsumer`
   (`apps/finance/src/events/`), and `finance.production` was added for the run
   events.

## Consequences

- A metric cannot drift from its documents: both are written in one
  transaction, and the journal says exactly which document contributed what.
- The rebuild command is also the consistency test of M5.8 — the integration
  test wipes `daily_metrics`, rebuilds it, and compares it row for row.
- The journal grows with the documents it records; it is the same order of
  magnitude as the ledger, which M5.9 already has to keep.
