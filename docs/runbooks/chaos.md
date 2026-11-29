# Chaos drills

M6.8 asks for one script that damages the platform while it works and then
proves, from the databases, that the work was neither lost nor doubled. This
runbook is how to run it, what it breaks, what each invariant means, and what
the last full run found.

## Running it

    npm run k8s:up
    kubectl -n bkdash port-forward svc/mailpit 8025:8025 &
    node scripts/chaos.mjs                 # three rounds, the milestone's walk
    node scripts/chaos.mjs --rounds=1 --load=45   # a quick round while changing it

The load talks HTTP to the Gateway on `http://127.0.0.1:8080` (kind publishes
port 80 there), the login code comes from Mailpit on 8025, and the checks read
the databases through `kubectl exec postgres-0 -- psql`. `127.0.0.1` rather
than `localhost`: Node resolves `localhost` to `::1` first and the
port-forward listens on IPv4 only.

Options: `--rounds`, `--load` (seconds of load per round), `--workers`,
`--fault-every` (seconds between faults), `--settle` (how long the drain may
take), `--apply-timeout` (how long one document may stay in flight),
`--gateway`, `--mailpit`, `--namespace`, `--no-chaos`. Exit code 0 means every
invariant held; 1 means one broke (the output names it); 2 means the drill
could not start (no gateway, no code, a fixture refused).

The drill creates its own world per run — items, a recipe, a supplier, a price
list and a customer, all suffixed with a timestamp — and opens with 2,000 KG of
raw material, so a sale never fails for want of stock. A rejection would then
be a defect, not the domain saying no.

## The load

Two workers draw from one request budget of 50 per minute, a little under the
Gateway's 60-per-user general limit: the drill has to measure the platform
under faults, not the throttler. Each worker runs the real flows:

- **production** — plan a run of five units, complete it, wait for inventory;
- **sale** — create an order, confirm it, wait for the reservation, invoice it,
  confirm the invoice with an `Idempotency-Key`, wait for `CONFIRMED`;
- **payment** — 50 SYP against an invoice the drill already confirmed;
- **purchase** — a purchase invoice of raw material, confirmed.

The invoice confirm is retried with the *same* idempotency key after a 5xx or a
timeout. That is the duplicate test: if the first request committed and only the
answer was lost, the repeat must return the committed result, not post the
invoice twice.

## The faults

Every `--fault-every` seconds one of these, chosen at random, interrupts the
load:

| Fault | What it proves |
| --- | --- |
| delete the RabbitMQ pod | the broker restarts without losing durable messages; the outbox republishes what a dying publisher confirm never acknowledged |
| delete an inventory pod | in-flight movements are redelivered to the restarted consumer and applied once |
| delete the sales pod | a document can be created, confirmed and answered across a restart |
| restart PostgreSQL | the services reconnect, the transactions in flight either commit or roll back whole |

Each fault waits for its workload (or the StatefulSet) to be ready again before
the next one: the drill is meant to look like one failure at a time, not a
cascade the platform was never designed to survive.

## The invariants

After the last round the drill waits for quiet — no unpublished outbox row in
any of the eight databases and no message in any queue, for three consecutive
reads — then checks, from SQL:

1. **No stuck invoice.** No invoice of the drill's customer is left in `DRAFT`
   or `CONFIRMING`: everything submitted reached `CONFIRMED`, `REJECTED` or
   `CANCELLED`. Before this check the drill finishes its own drafts — an
   invoice whose confirm call never answered is the client giving up, so it is
   confirmed again with the same key, as a human would. A `CONFIRMING` invoice
   is *not* retried: that one is the saga's job, and a stuck one is a defect.
2. **Every confirmed invoice has its COGS.** `cogs_base` is written from the
   inventory reply, so a null there means the reply was lost.
3. **One SALE movement per invoice line.** Counted per invoice from the
   inventory database; a redelivered message that applied twice shows up as an
   extra movement, a lost one as a missing movement.
4. **Exactly one ledger entry per confirmed invoice**, and the party balance
   equals invoices − payments − returns for the customer. Two sources of truth
   for the same money; the drill compares them.
5. **Stock balances equal the sum of stock movements**, in quantity and in
   value, for the drill's items.
6. **One published event per document.** Confirmed invoices and payments are
   counted against their outbox rows — a doubled confirm leaves two rows, a
   lost publish leaves one it never published.
7. **No unpublished outbox row and no queue backlog** after the drain, and no
   message in a `.dlq`.

A round whose faults did not recover prints those faults, and the drill fails
even if the invariants hold: an unrecovered outage is a defect of its own.

## What a break means

- **Stuck invoice** — the saga's reply never arrived, or arrived after the
  client gave up. Check `outbox_events` for `sales.invoice.submitted.v1` and
  the inventory `processed_messages` for its id.
- **Null COGS** — same path, the other direction: inventory applied the
  movement but `inventory.movements-applied.v1` did not reach sales.
- **Extra movement** — a redelivery applied twice: the idempotency key on
  `stock_movements` (or the status check in the handler) let it through.
- **Ledger vs documents** — a handler committed its document and died before
  the ledger entry, or the reverse.
- **Queue backlog** — a consumer is gone (`kubectl -n bkdash get pods`), the
  retry delays have not expired yet, or a poison message is cycling.
- **Dead letter** — the message's reason is in its headers; `rabbitmqctl
  list_queues` and the queue's payload tell you which event.

## The three-round walk

Run on 2026-11-23 on kind (`kubectl` 1.34, the M6.7 cluster), the milestone's
default: three rounds of 110 seconds, two workers, a fault every ~20 seconds.

| | |
| --- | --- |
| faults | 16 — rabbitmq 6, sales 4, inventory 3, postgres 3 |
| recovery | 6–12 s per fault, every one ready before the next |
| documents | 24 orders · 19 invoices · 23 production runs · 3 payments · 4 purchases |
| requests | 234 answered, 52 refused during the fault windows (502 domain
timeout, 503 inventory unavailable) |
| invariants | all ten held; 21 confirmed invoices matched their movements (19 from the load plus the 2 drafts it finished), ledger 5,100 = 5,250 invoiced − 150 paid |
| drain | outbox 0, queues 0 ready / 0 unacked, after 32 s |

`PASS — every invariant held after 3 round(s) of load and faults`.

The first attempt at the same walk failed one invariant: a `DRAFT` invoice
(`INV-2026-000011`). It was not the platform: the drill's confirm call had been
refused twice during a fault window, the worker gave up, and the invoice it had
already created stayed a draft. The drill now finishes its own drafts before
checking (`finishing 2 draft invoice(s) the load left behind` in the green run
above) — the finding was in the drill, not the platform, and the fix kept the
invariant meaningful by refusing to retry a `CONFIRMING` invoice, which would
have masked a real loss.

## After the drill

The drill leaves its documents in place; they are ordinary test data in a dev
cluster. Recreating the cluster (`npm run k8s:down && npm run k8s:up`) is the
clean reset. Nothing is written to the manifest tree, so the drill cannot break
an apply.
