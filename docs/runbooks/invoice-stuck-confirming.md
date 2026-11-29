# Invoice stuck in CONFIRMING

An invoice can sit in `CONFIRMING` after `POST /invoices/{invoiceId}/confirm`
returns 200. In that state the ledger debt is posted and the inventory
submission is in flight; the saga has not finalized.

This runbook covers how to tell a live CONFIRMING from a stuck one, and what to
do for each case.

## What CONFIRMING means

- The confirmation wrote the ledger debt and reserved inventory against the
  reservation/backorder.
- The inventory side answers later. Until it does, the invoice remains
  CONFIRMING rather than CONFIRMED.
- A stuck CONFIRMING is one that has not moved for longer than the expected
  inventory turnaround for that item/output, with no progress in the logs.

## First check: is it actually stuck?

1. Read the invoice: `GET /invoices/{invoiceId}`.
2. Look at:
   - `status` — must be `CONFIRMING`;
   - `paymentStatus`, `deliveryStatus` — unchanged until confirm finalizes;
   - `updatedAt` — if it is recent and the saga is still in progress, it may
     be normal, not stuck.
3. Read the inventory-side logs for the inventory submission tied to this
   invoice. The stuck case usually shows up there: a validation refusal, a
   stock mismatch, a missing ingredient, or a producer/consumer failure.

Do not declare it stuck just because it is not CONFIRMED yet. Confirm it has
been waiting longer than the normal inventory turnaround and that the logs show
no progress.

## Common causes

- **Inventory refused the submission.** The inventory consumer rejected the
  materials/consumption and the saga did not finalize. Look for the refusal
  reason in the inventory logs.
- **Missing ingredient or stock.** The run or the invoice line needs material
  that is not in stock or not reserved.
- **Version mismatch.** The invoice changed under the confirm attempt and the
  idempotency/version checks rejected the late step.
- **Payment allocation conflict.** A payment or return claimed the invoice in
  a way that blocks finalize.
- **Broker or consumer outage.** The inventory consumer did not receive or
  process the submission.

## What to do

### 1. Fix the inventory refusal first

If inventory refused the submission, fix that before anything else:

- correct the stock (receive purchase, adjust stock, release a hold);
- correct the invoice line (wrong item, wrong quantity, wrong price);
- correct the producer side if the message shape is wrong.

Do not force-confirm an invoice whose inventory side is refusing. That creates
a ledger/inventory mismatch.

### 2. If the cause is transient and fixed

If the failure was transient (broker, consumer restart, temporary lock) and the
inventory side is now healthy:

1. confirm the inventory consumer processed or can process the submission;
2. watch the invoice until it becomes CONFIRMED;
3. verify the ledger shows the debt and the inventory shows the movement.

### 3. If the invoice must not finalize

If the business decision is that this invoice should not confirm:

- cancel it with `POST /invoices/{invoiceId}/cancel` when the state allows it;
- or, if the saga already partially finalized, coordinate the reversal with
  finance/inventory so the ledger and inventory stay matched.

Do not leave a CONFIRMING invoice that has a partial ledger effect without a
reversal plan.

## What not to do

- Do not edit the invoice status by hand in the database. The status is driven
  by the saga; a manual status change breaks the ledger/inventory contract.
- Do not re-confirm an invoice that already confirmed on the inventory side but
  the gateway has not seen it yet — instead, refresh the read and check the
  inventory state.
- Do not assume a CONFIRMING invoice is unpaid work; the ledger debt may
  already be posted. Treat the money as real until the saga says otherwise.

## Records to keep

After managing a stuck CONFIRMING invoice, record:

- invoice id;
- how long it was CONFIRMING;
- the inventory-side reason (if any);
- the fix;
- the final status;
- whether any reversal was done and by whom.

## Related

- `POST /invoices/{invoiceId}/confirm` — the operation that enters CONFIRMING.
- `POST /invoices/{invoiceId}/cancel` — how to stop an unconfirmed invoice.
- `docs/runbooks/dlq.md`
- `docs/api/openapi.md` — the shared error envelope and reason codes.
