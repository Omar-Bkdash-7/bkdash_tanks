# ADR-053 — The stuck-return monitor (M4.9.3)

Status: accepted (M4.9.3, follow-up of M4.9.1 / M4.9.2)
Depends on ADR-051 (the retry and the shared payload), ADR-047 (the invoice
saga and its monitor), ADR-051's note that a lost message needs a monitor.

## Context

Two ways a return's restock can fail had no cure after M4.9.1:

- **a refusal** — inventory answered `movements-rejected`, the return is
  `FAILED`, and the retry route (M4.9.1/M4.9.2) republishes it on demand;
- **silence** — the event was published and no answer ever came back, so the
  return sits at `PENDING` forever. There is nothing to refuse and nobody to
  ask; the message may have been lost between the outbox write and the
  consumer, or the consumer may have died mid-apply.

The second is exactly the problem the invoice saga solved in M4.7.2 with
`sales.invoices.monitor`: find the documents stuck in the intermediate state
past a window and republish them, throttled by their own status history so a
document is asked about once per window instead of on every run. The movement
keys make the republish safe (`SALES_RETURN:{returnId}:{lineId}:1`), and after
M4.9.1 inventory answers a fully-applied replay from its ledger.

## Decision

1. **`sales.returns.monitor`, `{ olderThanMinutes = 15, limit = 50 }`** — the
   invoice monitor's message shape, because the operator's CronJob should not
   need two mental models. The reply is `{ ok, cutoff, examined, republished:
   [{ returnId, returnNo }] }`; `cutoff` is the instant the window opened, so a
   run reports the date it measured from rather than leaving it implicit.

2. **Only `CONFIRMED` + `PENDING` is examined.** `FAILED` belongs to the retry
   route (a person decided to ask again), `APPLIED` and `NOT_REQUIRED` need
   nothing. Mixing the two would let a cron job silently override a refusal a
   screen was built to surface.

3. **The window is measured from the last republish.** The cutoff compares
   against `MAX(status_history.created_at)` for `SalesReturn`
   `CONFIRMED → CONFIRMED` — the rows the retry and the monitor itself write —
   falling back to `confirmed_at` then `updated_at`. Every republish writes one,
   so the same row is both the audit trail and the throttle: a run cannot
   republish a document it has just republished.

4. **Oldest first, then the id.** `ORDER BY COALESCE(confirmed_at, updated_at)
   ASC, id LIMIT n`. A backlog is drained in the order it accumulated, and the
   id breaks ties deterministically so two runs never disagree about which
   document came first.

5. **The payload is the confirmation's own.** The monitor builds the event with
   the same `returnConfirmedData` (costs re-read from the invoice lines) and a
   new event id, so the republished event equals the original field for field.
   That equality is what the test asserts, and it is what makes inventory's
   movement key find the earlier movements.

6. **No credit, no quantity, no status change.** The monitor never writes the
   ledger and never touches `returnedQty`; the return stays `CONFIRMED` /
   `PENDING` and its history records only that it was asked again.

## Consequences

- A lost reply self-heals on the next run; a message lost forever is retried
  every window (the behavior an operator can see, not a silent stall).
- The CronJob is the same deployment shape the invoice monitor already uses — a
  call to `sales.returns.monitor`, no new queue and no scheduler in the service.
- Duplicate work stays impossible: a second republish moves the goods once
  (movement key) and answers from the ledger (M4.9.1), so the monitor cannot
  inflate stock even if it fires while the first answer is in flight.
