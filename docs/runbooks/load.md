# Load tests

M7.4 asks for the three critical paths under load — parallel invoice
confirmations on limited stock, simultaneous payments for one customer, and OTP
login against the rate limiter — with thresholds for p95 and the error rate, and
proof afterwards that the books are still consistent. This runbook is how to run
them, what each one proves, and what the last run found.

## Running it

    npm run k8s:up
    kubectl -n bkdash port-forward svc/mailpit 8025:8025 &
    scripts/k6/run.sh

The scenarios run in `grafana/k6:0.57.0` with `--network host`, so `localhost`
inside the container is the host's port-forward. The Gateway is
`http://127.0.0.1:8080` (kind publishes port 80 there), Mailpit is
`http://127.0.0.1:8025`, and the invariants are read through
`kubectl exec postgres-0 -- psql`. `127.0.0.1` rather than `localhost`: Node
resolves `localhost` to `::1` first and the port-forward listens on IPv4 only.

One scenario alone:

    docker run --rm --network host -v "$PWD/scripts/k6:/scripts:ro" \
      -e RUN_TAG=load-manual -e BASE_URL=http://127.0.0.1:8080 \
      grafana/k6:0.57.0 run /scripts/stock-race.js

Overrides for `run.sh`: `GATEWAY_URL`, `MAILPIT_URL`, `NAMESPACE`, `K6_IMAGE`,
`OUT_DIR` (default `/tmp/bkdash-load`, where each scenario's full output is
kept; the report's p95 is read back from it), `RUN_TAG`, `SCENARIOS` (default
`stock-race payments-race otp-limit`).

Exit codes: 0 every scenario met its thresholds and every invariant held; 1 one
of them broke (the output names it); 2 the stage was not reachable — no
Gateway, no Mailpit, no docker or kubectl.

## What each scenario proves

| Scenario | Load | Assertions |
| --- | --- | --- |
| `stock-race` | 6 invoices of one unit confirm in one batch against 3 units on hand | all 6 answer 200 or 409, none 5xx; exactly 3 end CONFIRMED, 3 REJECTED; no negative balance; balance = sum of movements |
| `payments-race` | 4 receipts of 100 fired twice with the same Idempotency-Key, one invoice of 400 | 8 requests create exactly 4 payments (the duplicate returns the first one or 409); no 5xx; invoice PAID for exactly 400; receipts = allocations = invoice total |
| `otp-limit` | 14 login-code requests at once for a throwaway address, after waiting one 60 s window | 10 accepted, 4 answered 429 with a message, no 5xx; one request after the window is accepted again |

The races are small on purpose. They prove *correctness under concurrency*, not
throughput: six confirmations in flight are enough to catch a lost update, and
they fit inside the Gateway's 60-requests-per-user-per-minute budget so the
numbers measure the platform, not the throttler. Throughput stays the job of
`scripts/k6/gateway-read.js` (`RATE=100`).

Thresholds: `checks rate==1`, `http_req_duration p(95) < 2000 ms` (1500 ms for
the OTP burst) and one counter carrying the domain claim (`stock_confirmed == 3`,
`payments_recorded == 4`, `otp_accepted == 10`). The two races also hold
`http_req_failed < 2%`; the OTP scenario omits that threshold because its
expected 429s count as failures, and asserts them with checks instead.

## What the output looks like

    === stock-race ===
    stock race: 6 invoices of one unit drafted against 3 on hand (load-1106-114501)
    stock race: 3 confirmed, 3 rejected, 6 of 6 settled (load-1106-114501)
    ...
    === invariants ===
      ok    stock: LOAD-load-1106-114501-PRD on hand 0, movements 0
      payments 4 · paid 400.00 · allocated 400.00 · invoice 400.00 PAID
      ok    payments: receipts equal the allocations
      ok    payments: the invoice is settled in full

    === report ===
    scenario       result   p95
    stock-race     pass     740 ms
    payments-race  pass     512 ms
    otp-limit      pass     96 ms

    PASS — every scenario met its thresholds and every invariant held

## Results

The recorded run is the deploy smoke on kind, `46034056051` (2026-11-27,
16:29–16:53 UTC, PR #35), `RUN_TAG=ci-27-1` — the first run with all three
scenarios in the step. The OTP burst waits 62 s before firing because the m5
walk and both races have just spent the same per-IP window; its 2m04s
iteration is that wait plus the recovery wait, not HTTP latency.

| Scenario | Checks | Requests | Failed | p95 | avg | max | The domain claim |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `stock-race` | 5/5 | 44 | 0 | 174.65 ms | 45.78 ms | 293.64 ms | 3 CONFIRMED, 3 REJECTED, 6 of 6 settled |
| `payments-race` | 5/5 | 38 | 0 | 278.70 ms | 57.50 ms | 325.13 ms | 4 payments, 0 duplicates refused, invoice PAID at 400 |
| `otp-limit` | 6/6 | 15 | 4 (the expected 429s) | 260.41 ms | 105.17 ms | 260.79 ms | 10 accepted, 4 throttled, recovery accepted |

The invariants, read from PostgreSQL after the run:

    ok    stock: LOAD-ci-27-1-PRD on hand 0.000, movements 0.000
    payments 4 · paid 400.00 · allocated 400.00 · invoice 400.00 PAID
    ok    payments: receipts equal the allocations
    ok    payments: the invoice is settled in full

    === report ===
    scenario       result   p95
    stock-race     pass     174.65ms
    payments-race  pass     278.7ms
    otp-limit      pass     260.41ms

    PASS — every scenario met its thresholds and every invariant held (ci-27-1)

`p95` here is the HTTP latency of the scenario's own calls. The stock race also
waits for the saga to settle its six invoices (polling, not request latency) —
about 2.6 s in the earlier run — so its wall-clock iteration is longer than
that number suggests.

### What the first run broke

The scenarios had never been executed, and five things had to change before
they passed — all in the scripts, none in a service:

1. **The login damper outlived `setup()`.** The deploy smoke signs in as the
   admin for the m5 walk, and the load step starts less than a minute later;
   Mailpit's resend damper holds the new code for 60 s, and k6's default
   `setup()` deadline is exactly 60 s. The stock race timed out before its
   batch. Both scenarios now allow six minutes for setup.
2. **One `RUN_TAG` for two races.** Both scenarios derive the customer, price
   list and item codes from `RUN_TAG`, so the second one hit a duplicate code.
   The payments race now uses `CP-`, `PP-` and `LOAD-<tag>-PAY`.
3. **Expected refusals counted as failures.** k6 counts every 4xx in
   `http_req_failed` unless the request says what it expects; the 409/422 a
   duplicate receipt may get would have broken the 2% budget. The batches now
   pass `http.expectedStatuses`.
4. **The summary export could not be written.** k6 runs as its own unprivileged
   user and could not write the mounted `/out`, so the report had no p95. The
   report now reads `p(95)` out of the end-of-test summary k6 prints, and each
   scenario's output is kept in `OUT_DIR`.
5. **The stock invariant matched the wrong item.** `LOAD-<tag>-%` also matched
   the payments race's item; the check now names `LOAD-<tag>-PRD` exactly.

The first run (deploy smoke `45712020837`, `ci-20-1`) is what showed all five;
the run that followed them (`45716749036`, `ci-21-1`) passed the two races.
The OTP burst joined the step in PR #35 and passed in `46034056051`.

The run also exposed an older bug in the walks: `smoke-m4.sh` and
`smoke-m5.sh` took the day from `date -u`, while the services file documents
under `FACTORY_TIMEZONE` (`Asia/Damascus`). Between 21:00 and 24:00 UTC the m5
walk asked the profit-and-loss report for the previous day and saw no revenue
(`-255,250` instead of `-254,650`). Both walks now ask for the factory day.

## Known limits

- The OTP scenario's "budget is back after the window" assumes the dev overlay's
  `AUTH_OTP_EMAIL_LIMIT` (20 per 15 minutes): 14 requests plus the recovery one
  leave 5. With the production policy (5 per 15 minutes) the recovery request
  would be limited by `auth` itself, not by the Gateway.
- The OTP window is per IP, not per address, and every walk and race signs in
  through the same route. The scenario therefore waits one full window (62 s)
  before the burst, on top of the 62 s before the recovery request: a manual
  run takes about two minutes even when nothing ran before it.
- `http_req_failed` counts every non-2xx/3xx answer, the expected 429s
  included, so the OTP scenario carries no threshold for it; the checks assert
  the 429s instead.
- The stock race settles through the saga, so its duration is dominated by the
  consumers, not by the request latency: `p(95)` covers the HTTP calls, and the
  polling has its own 60-second ceiling.
