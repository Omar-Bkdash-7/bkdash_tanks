# ADR-032 — the milestone on the cluster, and the smoke that proves it (M2.12)

Status: accepted (M2.12).

## Context

M1.12 put auth, notification and the gateway on kind with their migration
Jobs and the Gateway API entry point; M1.13 built and published the images
and M0.10.2 ran the CI gate. M2.12 adds the milestone's two services and,
more importantly, proves the thing the milestone is about: a purchase invoice
confirmed over HTTP moves stock exactly once, even when the pod that consumes
the event is killed while the event is in flight.

## Decisions

**1. Deployments carry a broker URL, not just a database URL.**
`inventory` and `procurement` get `INVENTORY_RABBITMQ_URL` /
`PROCUREMENT_RABBITMQ_URL` built with `$(VAR)` expansion from the
`bkdash-infra` Secret, next to the `DATABASE_URL` built from their own triple
of `bkdash-db`. The generated base Deployment of M0.10.1 had only the
database; a pod without the broker boots, answers `/health/live` and
`/health/ready` (readiness checks its database) and then silently never moves
stock. That is the failure mode a smoke test exists for, so the manifests say
it in a comment where the next person will look.

**2. Every schema-owning service has a Job, and the two seeds ride the Jobs.**
`migrate-inventory` and `migrate-procurement` follow M1.12.1's shape. The
sequence inside a Job matters: a Job's containers run concurrently, so the
seed is the second command of the SAME container
(`sh -c '… migrate-deploy && … db-seed'`), never a second container.

- `migrate-inventory` also seeds the four measurement units: an item names a
  unit, and the cluster would otherwise have an empty catalogue that accepts
  no item at all.
- `migrate-auth` also seeds the bootstrap ADMIN. Every permission in the
  system flows from a role, so no account other than the seeded ADMIN can
  exist before one does — and the smoke needs one to sign in as. Both seeds
  are `ON CONFLICT DO NOTHING`, so `k8s:up` twice leaves the cluster
  unchanged.

**3. `k8s:up` regenerates the development Secrets when they predate a layer.**
The existing rule regenerates `secrets.yaml` when it lacks `bkdash-auth`;
M2.12 adds the same predicate for `BOOTSTRAP_ADMIN_EMAIL`. Without it a copy
generated in M1.12 makes the auth Job fail on a missing secret reference.
The generated file stays gitignored; the example stays versioned.

**4. The smoke logs in through the product's own OTP flow.**
`scripts/smoke-m2.sh` does not mint a token with a signing key: it requests a
code for the seeded ADMIN, reads it from Mailpit (the same port-forward
`smoke-m1.sh` uses) and verifies it. That exercises auth → notification →
SMTP → Mailpit on the cluster, the damper included (the script waits out a
429 instead of failing). The ADMIN token carries the whole catalogue, so one
identity can read and write.

**5. The restart is the assertion, not a side effect.**
After the invoice confirms (status CONFIRMED, `inventoryStatus PENDING`), the
script deletes the inventory pod and waits for the rollout, then asserts
THREE independent facts:

- `onHand` becomes exactly `10` — a lost event leaves it at `0`, a doubled one
  leaves it at `20`;
- the ledger holds exactly ONE movement for the item, with quantity `10` — the
  redelivery after the restart must dedupe on the invoice, not append twice;
- the invoice reaches `APPLIED` — procurement's own record of the answer
  agreed, which is the M2.8 round trip still working after a pod death.

A timeout on any of the three is a failure, not a warning: an "eventually
consistent" stock balance is precisely the bug this milestone is about.

**6. CI gains the boot smoke; the image matrix gains the two services.**
`npm run test:e2e` joins CI as its own job: it boots real services in-process
over Testcontainers, so it needs Docker and nothing else, and separating it
keeps a lint failure from waiting thirty minutes for it. The image workflow's
matrix becomes five services — one Dockerfile, one cache scope (ADR-022), so
the two new images cost a shared-cache rebuild, not a cold one.

## Consequences

- `npm run k8s:up` now brings up five services, four migration Jobs and two
  seeds, and the printed summary points at both smoke scripts.
- The cluster's first ADMIN is a development credential in the example
  Secrets; later stages replace the Secret and the seed keeps its
  `ON CONFLICT` behaviour.
- `smoke-m2.sh` depends on `kubectl` and a Mailpit port-forward, and says so
  when either is missing. It is not part of `npm test`: it is a cluster
  walk, expensive by nature, and run where a cluster exists.
- A future consumer that must not double-apply needs the same three
  assertions; the script is the template.
