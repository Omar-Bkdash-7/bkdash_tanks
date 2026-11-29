# 067 — The live dashboard is a forgiving composition

Status: accepted (M5.9.2)

## Context

10-finance.md rule 2 makes the dashboard the screen that shows the shape of the
business on load: what customers owe, what suppliers are still waiting for, the
value of the stock, the cash in each account, and today's sales. None of those
numbers belongs to the gateway. Each is owned by the service whose tables and
rules produce it — sales for exposure, procurement for open invoices, inventory
for stock value, finance for accounts and revenue — and rule 2 forbids copying
them into one more table that would then need its own projection and lag.

Two things make the composition harder than five calls:

- A screen cannot wait on its slowest owner. The gateway's default domain RPC
  deadline is 15 s because a purchase invoice's confirm crosses into inventory;
  five such calls in parallel would let one sick service hold the page.
- A screen cannot fail because one owner is down. The other four numbers are
  still worth showing, and the user needs to know which one is missing and
  roughly why — not a 502 for the whole page.

## Decision

1. **The gateway aggregates over the domain RPC; no new data owner.** One
   contract message per part, parsed on both sides like every other route, and
   the answer is composed in `DashboardService`. The dashboard never reads a
   service's database and never keeps its own copy of the numbers.

2. **The parts run together, each with its own deadline.** `DomainRpcCall`
   grows an optional `timeoutMs` (the 15 s default stays for every existing
   route) and the dashboard passes 2 s (`DASHBOARD_RPC_TIMEOUT_MS`). The five
   calls go out in one `Promise.all`, so the page takes as long as the slowest
   part, not the sum.

3. **A part is present or explicitly missing, never absent.** Each section is
   `{ ok: true, data }` or `{ ok: false, reason }` with `reason` one of
   `unavailable` (no broker), `timeout` (deadline missed) or `failed` (a broken
   channel, a contract violation, a refusal). `partial` is true when any part is
   missing, so a client can show a banner without inspecting five objects.

4. **A timeout stays a 502 for the client, but has its own class.** Every other
   route already answered 502 to a domain failure, and the timeout is one; the
   client keeps that status by throwing `DomainRpcTimeoutException`, a
   `BadGatewayException` subclass that the dashboard can recognise when it
   writes `reason: 'timeout'`. This was caught by the existing sales e2e, which
   requires 502 from a silent inventory: mapping timeouts to 408 globally would
   have changed a contract no task asked to change.

5. **Only a complete dashboard is cached, for 10 s.** The cache is the reports'
   `ReportCachePort` under its own key (base currency and factory day), because
   the dashboard is live and its TTL is shorter than a report's. A partial
   answer is not stored: the moment the missing service answers again the next
   request is whole, instead of the user staring at a stale gap. A cached value
   that no longer parses is a miss.

6. **`reports:read` guards `/v1/dashboard`.** It composes the same reading the
   reports expose — including the costed stock value, which the gateway asks
   inventory for with `costs:read` — so the read permission, not
   `finance:read`, is the gate.

7. **The parts are the owners' smallest honest question.** Exposure is asked
   with the cached official secondary-currency rate (the contract's `fxRate`);
   open invoices as of the factory day; balances page by page (100 rows, at most
   10 pages) and the part says `truncated` when the cap stopped the sum; the
   account list is one page of 100 active accounts, also flagged when longer;
   today's sales are the profit-and-loss report for the single factory day, so
   revenue means the same thing here as in the reports.

## Consequences

- Stopping one service leaves four numbers and one named gap; the e2e proves it
  with a timeout-shaped error on sales and a broken channel on inventory.
- The dashboard is one RPC per owner per 10 s at most. A user refreshing the
  page a hundred times costs a hundred cache reads, not five hundred RPCs.
- The stock total is bounded: a catalogue past 1000 items shows a sum of the
  first 1000 and `truncated: true` rather than an unbounded crawl on page load.
- The composed numbers are as fresh as the cache and as correct as the owner
  that produced them; the gateway adds no arithmetic of its own beyond summing
  balances and stock values in their base currency.
