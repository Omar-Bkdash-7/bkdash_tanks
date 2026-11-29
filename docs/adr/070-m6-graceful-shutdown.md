# ADR 070 — Graceful shutdown and readiness

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.2 (docs/tasks/m6.md)

## Context

Until M6.2 a pod was replaced by deleting its process. The consequences were
small on a laptop and real on a cluster:

- A consumer cancelled mid-handler lost its ack; the broker redelivered the
  message and the handler's transaction ran twice (deduplicated, but wasted
  work, and an alert in between).
- The outbox worker's drain existed but ran *before* cancellation, so a
  message delivered while it was draining could still be cut off.
- `/health/ready` ran whatever indicators an app chose to register, and no
  app registered any: the endpoint answered 200 with PostgreSQL stopped. The
  endpoint also answered 200 after SIGTERM, while the pod was closing.
- Every Deployment declared a RollingUpdate with the default `maxUnavailable`
  (25%): a one-replica service was removed before its replacement was ready.

## Decision

1. **Every service enables shutdown hooks.** Auth, notification, gateway,
   inventory, procurement, production, sales and hr already did; finance and
   the generated `bkdash` template now call `app.enableShutdownHooks()` too,
   so a new service inherits it.

2. **Cancel, drain, then stop the outbox, then close.** A session's `stop()`
   now:
   - cancels its consumers (`channel.cancel` for the RPC servers, `stop()` for
     the event consumers);
   - waits for the handlers already delivered, bounded at 5 s
     (`InFlight`/`DEFAULT_DRAIN_MS`, libs/messaging);
   - stops the outbox worker (which already waits for its in-flight
     transaction);
   - closes the channels.

   The bound matters: a handler stuck on a dead dependency must not hold the
   pod past `terminationGracePeriodSeconds`. A handler that misses the bound
   loses its ack and the message is redelivered — at-least-once, never lost.

3. **Readiness is the dependencies the pod serves from.** `HealthModule.forRoot`
   accepts `postgres`, `rabbitmq` and `redis` URLs and builds the existing
   indicators with the shared `HealthIndicatorService`; each app passes the
   URLs it already resolves (auth adds Redis because its OTP and rate limit
   live there; the gateway has no database but has both its broker and its
   Redis). A stopped database or broker turns `/health/ready` into a 503 and
   the pod leaves the Service endpoints until it recovers.

4. **A draining pod is not ready.** `ShutdownState` flips a process-wide flag
   on SIGTERM (and again from `beforeApplicationShutdown`); the controller
   prepends a failing `shutdown` check while it is set. It is process-wide
   rather than per-app because a signal is, and a test that boots several
   apps must not register one listener per app.

5. **One lifecycle patch for all nine Deployments** (`base/patches/pod-lifecycle.yaml`):
   `maxUnavailable: 0` with `maxSurge: 1`, `terminationGracePeriodSeconds: 45`
   and a `preStop: sh -c sleep 5`. The preStop lets kube-proxy and the Gateway
   API drop the pod from their endpoints before SIGTERM arrives — the race
   that produced the occasional 503 during a rollout.

   The budget: 5 s preStop + 5 s consumer drain + up to 30 s outbox
   transaction + channel close, inside 45 s. Kubernetes' 30 s default would
   have cut the outbox transaction.

## Consequences

- A rolling update keeps at least one ready pod (`maxUnavailable: 0`) and a
  one-replica service briefly runs two (`maxSurge: 1`).
- Readiness now opens a short-lived connection per probe (PostgreSQL `SELECT
  1`, AMQP connect/close, Redis PING) instead of trusting a cached socket:
  every 15 s per pod. That is the point — a cached socket is what said 200
  with the database stopped — but it is an extra load the readiness interval
  sizes.
- A broker outage makes every service unready, including the ones whose HTTP
  routes would still answer reads. That is deliberate: an inventory pod that
  cannot consume is not serving its contract, and M6.8's chaos drills are
  what check the behaviour.
- The drain is bounded, so a hung handler still ends in a redelivery. No
  message is lost; some work may repeat, which the idempotent consumer
  already absorbs.
- RabbitMQ's own requeue of unacked messages remains the last line of
  defence: killing a pod at any moment loses nothing.
