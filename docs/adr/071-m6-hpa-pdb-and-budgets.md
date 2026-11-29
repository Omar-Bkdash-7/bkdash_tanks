# ADR 071 — Autoscaling, disruption budgets and measured resource budgets

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.3 (docs/tasks/m6.md)

## Context

M6.1/M6.2 left every service with the same textbook budget (`50m` CPU,
`128Mi` memory request, `512Mi` memory limit, no CPU limit) and no autoscaling:
the numbers were explicitly placeholders. A pod could be starved by a
neighbour, nothing reacted to load, and a node drain was free to evict every
replica of the only HTTP edge.

The milestone asks for measured numbers, not another guess.

## Measurements

Taken on the kind node (4 vCPU, ~8 GiB) with metrics-server v0.9.1:

- idle: `kubectl -n bkdash top pods` after the M6.2 rollout settled;
- walk peak: `kubectl top pods` sampled every 5 s while
  `scripts/smoke-m5.sh` drove the whole M5.10 scenario (login, stock, invoice,
  return, receipts, payroll, wage payment, expense, currency exchange,
  reports) — 30 samples;
- gateway under HTTP load: `k6 run -e RATE=100 scripts/k6/gateway-read.js`,
  sampled every 8 s.

| service | idle CPU | peak CPU | peak RSS |
| --- | --- | --- | --- |
| gateway | 1–2m | **161m** at 105 req/s (14m during the walk) | 70Mi |
| sales | 11m | 68m | 131Mi |
| inventory | 11m | 38m | 125Mi |
| production | 10m | 53m | 111Mi |
| hr | 10m | 53m | 115Mi |
| finance | 24m | 24m (idle is its peak: five ledger consumers + rates) | 112Mi |
| procurement | 10m | 25m | 107Mi |
| auth | 11m | 17m | 110Mi |
| notification | 2m | 8m | 92Mi |

Infrastructure for reference (not budgeted by this ADR): PostgreSQL 37m/88Mi,
RabbitMQ 210–382m/172Mi, Redis 7m/8Mi, Mailpit 11m/26Mi.

## Decision

1. **Requests ≈ 1.5× the measured peak, rounded to 25m; memory ≈ peak + 30–50Mi.**
   The request is what the scheduler reserves and what the HPA divides by, so
   it must reflect the working set, not the idle floor:

   | service | request | limit |
   | --- | --- | --- |
   | gateway | 100m / 128Mi | 500m / 256Mi |
   | sales | 100m / 160Mi | 500m / 384Mi |
   | inventory | 100m / 160Mi | 400m / 384Mi |
   | production | 75m / 160Mi | 300m / 384Mi |
   | hr | 75m / 160Mi | 300m / 384Mi |
   | finance | 50m / 160Mi | 250m / 384Mi |
   | procurement | 50m / 160Mi | 250m / 384Mi |
   | auth | 50m / 160Mi | 250m / 384Mi |
   | notification | 25m / 128Mi | 150m / 256Mi |

   CPU limits are 2.5–5× the request: a limit below the burst a request allows
   throttles a service that is not actually overloaded, and the HPA already
   reacts long before the ceiling. Memory limits are ~2× the observed RSS —
   Node's heap must not be allowed to grow into the node's memory.

2. **The prod-like stage doubles the CPU requests and raises memory by 40%**
   (`patches/replicas-and-limits.yaml`): same measurements, two replicas and a
   stage that is expected to absorb a pod restart. The values stay derived from
   the table above, not re-guessed.

3. **Three CPU HPAs, target 70% of the request.** Gateway (the HTTP edge)
   2→4 in dev and 2→6 in prod-like; sales and inventory (the order and stock
   paths, fed over the broker) 1→3 in dev and 2→4 in prod-like. Utilization
   against the request — not the limit — is the only target Kubernetes can
   compute without a custom metric. 70% leaves a third of the request as
   headroom for the pod that receives the next request while a new one boots.

4. **PDBs only where there is something to protect.** `minAvailable: 1`:
   - dev: the gateway only — the only service with two replicas;
   - prod-like: all nine services — every one runs two (gateway three).

   This blocks a node drain from evicting the last ready replica of a service;
   direct `kubectl delete pod` is not an eviction and does not consult the
   budget (the verification note records the distinction).

5. **metrics-server v0.9.1, installed by `k8s:up` from its pinned official
   manifest, with `--kubelet-insecure-tls`.** kind's kubelet serves a
   self-signed certificate with no IP SAN, so the server cannot verify it
   (`x509: cannot validate certificate for 172.18.0.2 because it doesn't contain
   any IP SANs`). The flag is added once, guarded by a check of the args list;
   the cluster is development-only, and a real cluster uses a CA-signed kubelet
   certificate instead.

## Consequences

- A load test at 105 req/s takes the gateway to 141% of its request and it
  scales 2→4 within one metrics cycle (~10 s); the load ends and it returns to
  2 after the default 5-minute scale-down stabilization.
- The autoscaled Deployments (gateway, sales, inventory) carry **no
  `replicas`** in the base or in either overlay's patch: the HPA owns the
  count. The dev gateway patch that used to set two replicas was removed and
  the prod-like gateway HPA keeps three as its floor, so `k8s:apply` no longer
  resets a scaled-out Deployment. The other six services keep a fixed replica
  count, because nothing scales them.
- Every new service needs a budget from a measurement before it is added to a
  stage; copying the gateway's numbers for a service with a different profile
  is exactly what this ADR replaces.
- The HPA cannot act without the Metrics API: `kubectl top` failing means the
  HPA reports `<unknown>` and holds its current replica count, which is the
  safe direction.
