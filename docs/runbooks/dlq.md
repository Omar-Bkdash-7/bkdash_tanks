# Handling the dead-letter queue (DLQ)

This runbook covers inspecting a message that failed processing and replaying it
after the root cause is fixed. bkdash does not have a shared DLQ UI yet: each
service writes its failed events to its own outbox/DLQ store, and the broker
retries before handing a message to the DLQ.

## What the DLQ is here

- A message reaches the DLQ when all retry attempts are exhausted or when a
  handler decides it cannot recover and re-publishes to its DLQ topic/queue.
- The DLQ is per-service: auth, sales, inventory, procurement, finance, hr,
  notification, and the gateway each have their own failed-message records.
- An event in the DLQ is **not** automatically retried; replay is a manual
  decision after you confirm the cause is fixed.

## Before you touch the DLQ

1. Find the failing message id, the service, the queue/topic, and the failure
   reason. Prefer the service logs over guessing.
2. Read the message payload and the error that put it there.
3. Decide whether the failure is:
   - transient (broker, network, temporary lock); or
   - permanent because the input is bad; or
   - permanent because a dependency is missing or a precondition is false.

Do not replay until you know which one.

## Inspecting a message

Service-by-service, the pattern is the same:

1. Locate the failed record: service logs, the outbox table, or the DLQ store
   for that service.
2. Read:
   - the message id;
   - the queue/topic name;
   - the body (if it is safe to print — never print secrets, tokens, or
     customer PII you do not need);
   - the error or rejection reason;
   - the time it failed and how many retries were attempted.
3. Correlate with the business action: which invoice, order, payment, run, or
   user did this message belong to? That tells you whether a replay could
   cause a duplicate or a side effect.

If the message contains PII or secrets you do not need for the diagnosis, do
not print them. Diagnose by id and by type, not by dumping the whole body.

## Deciding to replay

Replay when all are true:

- the failure was transient and is now fixed; or
- the handler logic or a dependency was broken and is now fixed; and
- replaying will not create a duplicate side effect (the operation is
  idempotent, or you have a plan for the duplicate).

Do **not** replay when:

- the message itself is invalid and you have not corrected the producer; or
- replaying would double-charge, double-ship, double-count, or create a
  duplicate document; or
- the failure is a real business rule refusal, not a technical error.

If you are unsure whether replay is safe, stop and treat it as blocked rather
than guessing.

## Replaying a message

1. Fix the root cause first. This may be a code deploy, a configuration fix,
   a missing dependency, or a corrected producer message.
2. Re-publish the exact failed message to the service's incoming queue/topic,
   with the same id if idempotency depends on it, or with a new id and a note
   if the operation is not idempotent. Prefer the service's own replay tooling
   if it exists; if it does not, re-publish from the DLQ store using the same
   shape the producer sent.
3. Watch the service logs for that message id.
4. Confirm the business result: the invoice is now CONFIRMED, the payment now
   allocated, the run completed, the notification sent, etc. Do not stop at
   "the handler returned ok" — verify the actual state.

## If replay fails again

1. Stop replaying the same message in a loop.
2. Compare the new failure with the old one. If they are the same and the
   message body is unchanged, the problem is likely still the message or the
   handler logic, not transient noise.
3. Either correct the message and re-publish a corrected copy, or escalate to
   code/docs fix.
4. Record the outcome in the incident note.

## Records to keep

After any DLQ action, record:

- message id;
- service and queue/topic;
- why it went to the DLQ;
- what was fixed;
- whether it was replayed or dropped;
- the final business state.

This record is what the next on-call person needs when the same message shape
pops up again.

## Related

- `docs/runbooks/invoice-stuck-confirming.md`
- `docs/runbooks/inventory-event-failed.md`
- the service's outbox/DLQ store docs
