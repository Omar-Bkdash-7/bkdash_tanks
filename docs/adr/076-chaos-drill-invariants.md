# ADR 076 — The chaos drill checks invariants, not that pods restart

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.8 (docs/tasks/m6.md)

## Context

M6.2 and M6.3 gave the platform replicas, grace periods, drains and readiness
that fails when a dependency is gone. M6.5 gave it backups, M6.6 a locked-down
network, M6.7 TLS and traffic policies. None of those is worth much if a pod
deletion during real work leaves a document stuck or an event applied twice,
and nothing so far tested that: the smoke walks are sequential and the k6
profile only reads.

The milestone asks for a script that damages the platform while it works and
then checks invariants: no stuck invoice, no lost or duplicated event, stock
balances equal their movements, party balances equal invoices and payments.

## Decision

1. **A script, not a chaos operator.** Chaos Mesh and friends are a second
   control plane to install, learn and keep working on a laptop cluster that is
   recreated often. The faults the milestone names — delete these pods, restart
   PostgreSQL — are four `kubectl` calls, and the value is in the checks, not
   in the injector. The script stays a script until the drills need faults
   kubectl cannot express (network partitions with latency, disk pressure).

2. **The load is the real API, under the real rate limit.** The drill signs in
   with an OTP, creates items, a recipe, a supplier, a price list and a
   customer, then runs production, sales, payments and purchases through the
   Gateway. Two workers draw from a client-side budget of 50 requests a minute,
   just under the Gateway's 60-per-user general limit (M1.8): a drill that
   spends its time in 429s measures the throttler, not the platform.

3. **Damage is one fault at a time, and it waits for recovery.** Each fault
   waits for its Deployment or StatefulSet to report ready before the next
   starts. The platform is designed for one dependency at a time; a cascade
   would produce findings about a scenario nobody promised to survive, and
   would make a failure impossible to attribute to one fault.

4. **The checks read the databases, not the API.** An API response proves what
   a service believed at that moment; `psql` through the PostgreSQL pod proves
   what was committed. Every invariant is a SQL query, and every one compares
   two independent records of the same fact — invoice status against movement
   count, ledger against documents, balance against the movement sum, outbox
   rows against confirmed documents.

5. **A retried confirm reuses its idempotency key.** The load's confirm calls
   carry `chaos-<run>-inv-<invoiceId>` and repeat the *same* key after a
   timeout. A duplicate here would show up as two published
   `sales.invoice.confirmed.v1` rows and a doubled ledger entry, which is
   exactly the invariant the milestone asks about. The drill does not try to
   trigger the duplicate from outside; it makes the ordinary race (request
   committed, answer lost) happen by deleting the pods while it runs.

6. **Quiet before conclusions.** The drill waits for the outbox to be empty in
   all eight databases and every queue to be empty for three consecutive reads
   before checking anything. Without that, "stuck" would just mean "still in
   the retry delay queue", and the retry schedule (5 s, 30 s, 5 min) is longer
   than a round.

7. **A fault that does not recover fails the drill**, even if every invariant
   holds afterwards: an outage the platform does not come back from is a
   finding on its own, and hiding it behind a green invariant table would be
   the wrong report.

## Consequences

- The drill is a dev-cluster exercise: it deletes pods and restarts PostgreSQL,
  so it must never run against a stage anyone depends on. The README and the
  runbook say so.
- It is deliberately slow: at 50 requests/minute a round of 90 seconds produces
  on the order of ten to twenty documents, not thousands. That is enough to
  interleave with four faults and to compare totals exactly; a load test that
  produces numbers nobody can reconcile would be the wrong tool.
- The checks are specific to the sales and inventory agreements; a new saga
  needs its own invariant, added to `scripts/chaos.mjs` and to the runbook.
- Recreating the cluster is the reset. The drill leaves ordinary test data in a
  dev cluster and writes nothing to the manifest tree, so it cannot break an
  apply.
