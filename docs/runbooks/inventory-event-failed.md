# Failed inventory event

An inventory event can fail to process. When that happens the event goes to the
inventory service's DLQ or is retried until it exhausts retries, and the
affected stock/opinion does not update as the producer expected.

This runbook covers recognizing a failed inventory event, diagnosing the cause,
and recovering without breaking the stock ledger.

## What counts as a failed inventory event

- An event that the inventory consumer rejected after all retries.
- An event that the consumer moved to its DLQ.
- An event that the producer believes succeeded but the inventory state did not
  change as expected (this is usually a producer/consumer mismatch, not a
  mystery; treat it as a failed event until proven otherwise).

Examples:

- a production run completion that should consume materials but did not;
- a purchase receipt that should increase stock but did not;
- a stock adjustment that should post but was refused;
- a return that should restock but was refused.

## First check

1. Find the event id, the event type, and the service that owns it.
2. Read the failure reason from the inventory logs or the DLQ record.
3. Identify the business object: which run, purchase, adjustment, return, or
   stock line does this event belong to?
4. Check current stock state for the affected item/sku/lot. Is it short of what
   it should be? Has the event partially applied?

Do not assume the stock is wrong. First confirm the event is truly failed and
not just slow.

## Common causes

- **Bad input shape.** The event payload or its nested line items are invalid
  (missing item, missing quantity, bad money, unknown lot, bad uuid).
- **Stock precondition not met.** The event needs a reservation, a balance, or
  a lot that does not exist.
- **Version/clash conflict.** The item or lot changed under the event and the
  event was refused as a conflict.
- **Measurement mismatch.** The event's quantities, units, or conversions do
  not reconcile (e.g. wrong unit conversion, wrong tankSpec for FINISHED_GOOD).
- **Dependency failure.** A downstream service or a required reference is
  unavailable or refused.
- **Idempotency/version conflict.** The same event was already processed or a
  later version superseded it.

## What to do

### 1. Fix the cause, then decide on the event

For a bad input shape or a wrong reference, fix the producer or the data and
re-publish a corrected event. Do not replay an invalid event unchanged; replay
only fixes transient technical failures, not bad inputs.

For a precondition failure, fix the precondition (receive stock, release a hold,
correct a lot) and then decide whether the original event is still the right
operation or whether a new, corrected event is better.

### 2. Replay a corrected or transient event

If the cause is fixed and replaying is safe (idempotent operation, or you have
a duplicate plan):

1. re-publish the event (same id if idempotency depends on it; corrected id if
   not) to the inventory incoming queue/topic;
2. watch the inventory logs for that event id;
3. confirm the stock ledger now reflects the expected movement.

### 3. If the event must not apply

If the business answer is that this event should not happen:

- send the correct reversal/corrective event instead of forcing the original;
- document why the original was refused and what replaced it.

Do not force-apply a refused inventory event by editing stock by hand. The stock
ledger is the source of truth; if it refused the event, force-applying it
breaks the ledger.

## Reconcilation after recovery

After any fix, confirm:

- the stock ledger shows the expected movement;
- the related document (run, purchase, adjustment, return) reflects the same
  state;
- there is no duplicate movement from replay.

If the ledger and the document disagree, stop and reconcile before closing the
incident. A stock ledger mismatch is worse than a delayed event.

## Records to keep

- event id and type;
- owning business object (run id, purchase id, adjustment id, return id);
- failure reason;
- what was fixed;
- whether the event was replayed, corrected, or dropped;
- final stock state.

## Related

- `docs/runbooks/dlq.md`
- `docs/runbooks/invoice-stuck-confirming.md`
- the inventory consumer/docs for the specific event type
