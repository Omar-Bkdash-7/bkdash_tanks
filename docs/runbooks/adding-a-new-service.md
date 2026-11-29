# Adding a new service with the template

This runbook covers adding a new service to bkdash using the project's service
template, from the first scaffold to the point it is part of the platform CI/CD
and reachable in the same way as the existing services.

It assumes you already know what the service should do. This runbook is about
the mechanics of bringing it into the repo and the platform, not about product
design.

## Before you start

Make sure you know:

- the service's bounded responsibility;
- what it owns (database, queues, outbound RPCs, secrets);
- what already exists that it should reuse (common libs, messaging, auth, rate
  limiting, templates);
- whether it exposes a public route (then the gateway owns the route) or is
  internal only (then it is reached by RPC/event traffic).

A new service that exposes end-user traffic must go through the gateway. A new
internal service still needs to fit the platform: same logging, same secrets
discipline, same CI, same deploy shape.

## 1. Scaffold from the template

Use the service template to create the service scaffold:

- the app shell (module, controller, main entrypoint);
- the testing layout (unit, integration, e2e as the template prescribes);
- the CI shape (lint, typecheck, test) consistent with the repo;
- the deploy shape (Dockerfile if the template provides one, kustomize
  placement if applicable).

Do not invent a parallel structure for one service. If the template says one
thing and your service needs another, change the template or the service within
the same conventions, not both into something unique.

## 2. Make it build and pass its own gates

Before wiring it into the platform:

1. build it locally;
2. run its lint/typecheck;
3. run its unit tests;
4. run its integration tests if it has them;
5. run its e2e if it has them.

A new service that does not pass its own gates should not be merged as "ready to
wire up." Fix it first.

## 3. Fit it into the platform patterns

Make sure the service uses the platform conventions that already exist:

- the same logging and correlation-id discipline as the others;
- the same error envelope conventions where it is a gateway-exposed route;
- the same secrets discipline (secrets outside the repo, not in code or commits);
- the same messaging/outbox pattern if it publishes or consumes events;
- the same auth/RPC pattern if it talks to auth or other services.

If the service needs a new pattern, that pattern should be justified and added
deliberately, not copy-pasted ad hoc.

## 4. Give it a database if it needs one

If the service owns data:

- create its schema/migrations through the controlled migration path the
  platform uses;
- do not hand-edit a running database to bootstrap a new service;
- make the migration idempotent and reviewable.

## 5. Give it secrets correctly

- Put secrets in the secret store or the platform secret mechanism, not in the
  repo, not in the Dockerfile, not in an example that becomes real by accident.
- Keep local/dev overrides as examples only and clearly marked as examples.
- Document which secrets the service needs and what happens if they are missing
  (fail fast, not silently).

## 6. Wire it into CI/CD

- Add the service to the existing CI gates so it is linted, typechecked, tested,
  and built on every PR that touches it.
- Add its deploy shape to the platform deploy so it lands on the cluster with
  the others.
- If the service exposes an end-user route, register it through the gateway and
  document the route as part of the public contract.

## 7. Document it

A new service is not "done" when it runs. Document:

- what it owns and what it does not own;
- its public routes (if any) and where they live in the contract;
- its secrets;
- its queues/topics if it uses messaging;
- how to run it locally;
- how to test it;
- anything on-call needs to know when it is unhealthy.

## 8. Verify from a clean checkout

Before you call it done:

1. check out the repo fresh;
2. follow the docs you wrote;
3. get the service running locally or in the platform dev environment;
4. exercise the public path if it has one;
5. confirm the CI gates pass for the new service's code.

If the docs are missing a step, add it. If the template or the platform does not
support a needed step, say so explicitly rather than leaving it implicit.

## Common mistakes

- adding a service that reinvents a platform concern already handled elsewhere;
- putting real secrets into the repo or into an example file that becomes real;
- wiring a public route directly on a service instead of through the gateway;
- skipping the clean-checkout verification and leaving a step undocumented.

## Related

- `docs/README.md`
- `docs/architecture.md`
- `docs/api/openapi.md` — if the new service exposes a public route, it becomes
  part of the frozen `/v1` contract.
