# ADR-051 — Republishing the restock of a return that failed (M4.9.1)

Status: accepted (M4.9.1, follow-up of M4.9 / docs/tasks/m4.md)
Depends on ADR-049 (cancellation and returns), ADR-046 (the invoice saga),
ADR-038 (production's retry-and-reversal) and M2.8's purchase-invoice retry.

## Context

A return is confirmed in the request that writes it (ADR-049): the credit
exists the moment the goods come back, whether or not inventory can move them.
The inventory answer arrives later and only records how far it got —
`inventoryStatus` = `PENDING`, `APPLIED` or `FAILED`.

`FAILED` had no way out. A return whose restock inventory refused stayed
`CONFIRMED` / `FAILED` forever: the credit was right, the ledger was right, but
the goods never came back into stock and no screen could ask again. Procurement
solved the same problem in M2.8 with `procurement.purchase-invoices.retry`,
which republishes the confirmation of an invoice whose sync failed; production
did the same in M3.6. Sales had the pattern and not the branch.

The constraint that makes a republish safe already exists: an inventory
movement's key is `SALES_RETURN:{returnId}:{lineId}:1` (05-inventory.md), so a
second event carrying the same document finds every movement it wants and moves
nothing. What the event id changes is only which redelivery the broker sees.

## Decision

1. **Retry is a republish, never a rewrite.** `sales.returns.retry`
   (`{actor, returnId}`) does not touch the lines, the total, the dates or the
   credit. It moves `inventoryStatus` back to `PENDING` and publishes
   `sales.return.confirmed.v1` again under a new event id, with the same
   payload. There is no "retry count" and no new column: a failure is a state of
   the sync, and the outbox and `status_history` already record every attempt.

2. **The guard is the state, under a row lock.** In one transaction, lock the
   return row with `SELECT ... FOR UPDATE`, then require `CONFIRMED` **and**
   `inventoryStatus === 'FAILED'`. Anything else is `not_failed` — `APPLIED`
   has nothing to do, `PENDING` is already being answered, and `NOT_REQUIRED`
   (a scrap-only return) has no stock to move. The lock is what makes two
   concurrent retries one after the other: the second finds `PENDING`.

3. **A scrap-only return is refused explicitly** (`nothing_to_restock`) even
   when a stale `FAILED` answer contradicts its `NOT_REQUIRED` default. The
   alternative — publishing an event the consumer would ignore — would leave the
   screen convinced it had asked for something.

4. **The payload is rebuilt from the document.** The confirmation builds its
   event from the row it just wrote; the retry builds it from the row it read,
   with `unitCostBase` read back from the invoice lines (the return line does
   not store a cost). Both go through one function, so the two events are equal
   field for field — the test asserts exactly that instead of trusting it.

5. **The status history records a republish, not a transition.** One row
   `CONFIRMED → CONFIRMED` with `reason: "retry: republished
   sales.return.confirmed.v1"`. Inventing an intermediate status would make the
   document look like it changed stage; it did not.

6. **Inventory answers a replay from the ledger.** When every movement a return
   asks for already exists (a redelivery, or a retry after the goods moved but
   the reply was lost), the consumer no longer returns silently: it rebuilds
   `inventory.movements-applied` from the movements already recorded. Without
   this, a retry that found the work done would leave sales at `PENDING` with
   nothing left to answer — the failure mode M4.7.2's monitor exists to avoid
   for invoices. The invoice branch of the same consumer already answers from
   the ledger for exactly this reason.

## Consequences

- The retry screen is `sales.returns.list` filtered by `inventoryStatus:
  'FAILED'`, plus one call; no new read contract.
- A retry after a partial application is safe: the movement key deduplicates per
  line, so the lines that did move stay, the ones that did not are applied, and
  the reply now reports the complete set.
- Nothing here can move money: the credit entry's key
  (`SALES_RETURN:{id}:CREDIT`) is written once at confirmation and the retry
  never touches the ledger.
- A return stuck at `PENDING` forever (inventory never answered at all) is still
  invisible to retry — that is a lost message, not a refusal, and belongs to the
  monitor work M4.7.2 did for invoices rather than to this guard.
