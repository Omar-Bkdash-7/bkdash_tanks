# Verification — the services re-subscribe after a broker restart

Scope: `libs/messaging/src/supervisor.ts` (new), every runner that opened its
own connection (`auth`, `inventory`, `procurement`, `production`, `sales`,
`notification`'s two runners, and the gateway's revocation consumer, identity
client and domain client), plus the unit and integration coverage.

## The gap this closes

Each service connected once, in `onApplicationBootstrap`, and never again. A
consumer is a property of a channel and a channel dies with its connection, so
restarting RabbitMQ left every `*.rpc` queue with zero consumers while the pods
still reported Ready — the M4 review observed `auth.otp.verify` with 1 message
and 0 consumers, and the only cure was `kubectl rollout restart deployment/…`.

`MessagingSupervisor` now owns the connection. On `close` it tears the dead
session down and runs the service's `open(connection)` again on a fresh
connection: the topology is re-declared, the consumers re-subscribed, the RPC
client/server rebuilt and the outbox worker restarted. Reconnects back off 1 s,
2 s, 4 s … capped at 30 s; the first connect still fails fast, because a
refused connect at boot is a configuration error and the pod's restart policy
is the right signal.

## What was checked, and how

### 1. Unit tests — `libs/messaging/src/supervisor.spec.ts`

`npx vitest run libs/messaging/src/supervisor.spec.ts` → **9 passed**.

| case | assertion |
| --- | --- |
| boot | one connection, one session, `connected`, zero reconnects |
| drop | session rebuilt, old session's `stop` ran, `reconnectCount === 1` |
| repeated drops | two reconnects, still connected |
| refused reconnect | the failed dial is retried; the attempt that succeeds builds session #2 |
| session fails on the new connection | half-built connection closed, retry scheduled, no leak |
| `stop()` while waiting for the timer | no further session |
| `stop()` twice, on a dead connection | resolves both times |
| first connect refused | `start()` rejects (fail fast) |
| boot session throws | `start()` rejects |

### 2. Integration test — `libs/messaging/src/reconnect.int-spec.ts`

Real RabbitMQ (Testcontainers, `rabbitmq:4.3-management-alpine`). The broker is
taken away and brought back **at the same address** with
`rabbitmqctl stop_app` then `start_app`: every client connection and consumer
dies exactly as in a pod restart, while the host/port a service is configured
with stays valid.

```
✓ consumes again on the same queue after the broker comes back  3258ms
```

Steps the test asserts: publish → consumed; `stop_app` (exit 0) → the
supervisor reports `connected === false`; `start_app` (exit 0) → connected
again with `reconnectCount === 1`; publish → consumed by the **second** session
(`sessions === 2`, `received === ['before the restart', 'after the restart']`).

Note on the first attempt: restarting the *container*
(`stop({remove:false})` + `docker start`, and `container.restart()`) hands the
test a **new mapped host port** on this Docker version, so the supervisor was
correctly retrying an address nothing listens on any more. That is Docker's
port allocator, not the service's recovery — hence `stop_app`/`start_app`.

### 3. Gates

`npm run typecheck` — clean. `npm run lint` — 0 warnings, 0 errors (412 files).
`npm test` — 71 files, **580 passed**.

### 4. Cluster run — a real RabbitMQ restart, no pod restarted

`K8S_REBUILD_IMAGES=1 npm run k8s:up` rebuilt and rolled all seven services with
the new code, then the broker itself was restarted through its StatefulSet:

```
kubectl -n bkdash rollout restart statefulset/rabbitmq
```

Before and after, `rabbitmqctl list_queues name consumers`:

| queue | before | after |
| --- | --- | --- |
| `auth.otp.verify` | 1 | 1 |
| `sales.customers.create` | 1 | 1 |
| `sales.returns.monitor` | 1 | 1 |
| `inventory.sales` | 1 | 1 |
| `notification.sales` | 1 | 1 |

Every application pod kept `RESTARTS 0` and its original creation timestamp,
so nothing was rolled to get those consumers back. The pods' own logs show the
mechanism:

```
{"scope":"auth.rpc","msg":"auth.rpc.connection_closed"}
{"scope":"auth.rpc","reconnects":1,"msg":"auth.rpc.reconnected"}

{"scope":"sales.rpc","delayMs":2000,"attempt":2,"msg":"sales.rpc.reconnect_scheduled"}
{"scope":"sales.rpc","delayMs":4000,"attempt":3, …}
{"scope":"sales.rpc","delayMs":8000,"attempt":4, …}
{"scope":"sales.rpc","delayMs":16000,"attempt":5, …}
{"scope":"sales.rpc","queues":[ …41 queues… ],"msg":"sales.rpc.serving"}
{"scope":"sales.rpc","reconnects":1,"msg":"sales.rpc.reconnected"}
```

The ladder is visible: the broker took ~35 s to come back, so sales climbed
2 → 4 → 8 → 16 s and then re-declared and re-served all 41 queues. A reconcile
Job created from its CronJob after the restart answered
`{"result":{"ok":true,"checked":0,"repairs":[]}}` and completed.

During the image rollout itself a few `sales-*` monitor Jobs showed `Error`
(exit 2, "no reply"): they fired in the window where the old sales pod was
being replaced and the new one was not serving yet. The next scheduled tick
(`sales-invoices-monitor-29920965`) was `Complete` in 4 s, so that is the
rollout gap, not a reconnect failure.

## Not checked

- No end-to-end run of the whole suite after the refactor (the integration
  shards and the e2e smoke were not re-run in full); the runners' bootstrap is
  covered by the unit suite and by the cluster check below.
- The 30 s backoff ceiling and a broker that stays down for minutes were not
  exercised against a real outage window — the ladder is unit-tested, the
  outage itself is not.
