# ADR 081 — Load tests for the critical paths

Status: accepted (M7.4).

## Context

M7.4 asks for load tests of three paths — parallel invoice confirmations on
limited stock, simultaneous payments for one customer, and OTP login against
the rate limiter — with p95 and error-rate thresholds, runnable from the k6
Docker image, and a consistency check in the databases afterwards. The
milestone's flows are 1 (confirm a sales invoice) and 4 (a payment in a
different currency).

The repository already has one k6 script, `scripts/k6/gateway-read.js` (M6.2),
which drives `/docs-json` during a rollout, and `scripts/chaos.mjs` (M6.8),
which drives the real flows with Node and checks the same invariants under
faults. Neither loads a *concurrent* write path: the read script has no
identity and no data, and the chaos drill deliberately serialises its calls.

Constraints that shaped the design:

- **One identity.** The Gateway's general throttler is 60 requests per user per
  minute (`GATEWAY_RATE_LIMIT_USER`), and the OTP routes 10 per IP per minute.
  A load test with one admin account must fit under that budget, or it measures
  the throttler instead of the platform.
- **Concurrency is the assertion.** The failure this test exists to catch is a
  lost update: two confirmations both reading "3 on hand". That needs the
  requests to leave at the same instant, not merely to be quick.
- **k6, not Node.** The milestone says "run with the Docker image", so no
  `npm install` and no Node script on the operator's machine.

## Decision

1. **Three scripts, one batch each.** `stock-race.js`, `payments-race.js` and
   `otp-limit.js`, all importing `lib/api.js` (sign-in through Mailpit,
   request helpers, fixtures). The concurrent part of each is a single
   `http.batch()`: k6 sends a batch in parallel from one VU, so six
   confirmations really are six in flight. Everything before it — fixtures,
   drafting the invoices — is sequential, because that is not what is measured.
2. **Fixtures through the API, no SQL seeding.** Items, an OPENING stock
   adjustment, a price list and a customer, all tagged `LOAD-<RUN_TAG>`; the
   runner passes `RUN_TAG` in so it can read the same rows back afterwards.
   Direct invoices rather than orders: an order reserves stock at confirmation,
   which would move the race to the wrong document.
3. **Thresholds per scenario**, all static and visible in `options`:
   `checks: rate==1`; `http_req_duration: p(95) < 2000 ms` (1500 ms for the
   OTP burst, which does no work but a lookup); `http_req_failed < 2%` (the
   expected 409s and 429s are counted by `check`s, not by that metric); and one
   counter per scenario carrying the domain assertion — `stock_confirmed`,
   `stock_rejected`, `payments_recorded`, `otp_accepted`, `otp_throttled`.
4. **The databases decide consistency.** `run.sh` reads PostgreSQL through
   `kubectl exec postgres-0 -- psql` after the scenarios: the balance is not
   negative and equals the sum of the movements; the receipts equal the
   allocations and the invoice total. k6 can only see what the API answered.
5. **In the deploy smoke, last.** (Revised after the first run: the scenarios
   had never executed against a cluster, so nothing proved their fixtures and
   queries matched the API.) `.github/workflows/deploy-smoke.yml` runs
   `scripts/k6/run.sh` with `SCENARIOS="stock-race payments-race"` after the m5
   walk, on the cluster that walk leaves behind, and reports it in the same
   verdict table as the walks. It is last because both races write stock,
   invoices and receipts, and smoke-m5's profit-and-loss table is for a factory
   day with nothing else on it. The costs are real: about four more minutes on a
   run that already takes twenty-odd, and numbers that depend on the runner's
   CPU — which is why the thresholds are correctness-shaped (counts and 1s of
   checks) with only a loose 2 s p95, not a performance budget. Throughput
   measurements stay manual, with `scripts/k6/gateway-read.js` and `RATE=100`.

## Alternatives rejected

- **k6-operator / a load-test Job in the cluster.** More moving parts, and the
  image has to live in the cluster's registry; the Docker image was explicitly
  requested.
- **Node, reusing `chaos.mjs`.** Cheaper to write, but the milestone names k6
  and the Docker image, and `chaos.mjs` already covers the fault case.
- **A separate login per virtual user.** Would remove the 60/min ceiling, but
  creating users needs invitations and an OTP login each — many more requests
  than they save, and the admin budget in the dev overlay is 20 codes per 15
  minutes.
- **Raising the throttle for the load run.** It would make the numbers look
  better and stop testing the platform as deployed.

## Consequences

- The races are small on purpose (6 invoices, 8 receipts, 14 OTP requests).
  They prove correctness under concurrency, not throughput; the throughput
  profile stays `gateway-read.js` with `RATE=100`.
- Every scenario spends part of the seeded admin's OTP budget (one login), so a
  load run shortens what the smoke walks have left in the dev overlay. The OTP
  scenario itself uses a throwaway address.
- `run.sh` needs `docker` and `kubectl` on the operator's machine and a
  port-forward to Mailpit; without them it exits 2 before running anything.
- In CI the step is `continue-on-error` and the verdict step reports it, so a
  failed race is named in the run summary instead of stopping the job at that
  step.
- The deploy smoke now passes with both races: 3 confirmed / 3 rejected on the
  stock race, 4 receipts and one PAID invoice at 400 on the payments race, p95
  179 ms and 258 ms, no failed requests, every database invariant holding
  (deploy smoke `45716749036`, `RUN_TAG=ci-21-1`). See
  `docs/runbooks/load.md`.
