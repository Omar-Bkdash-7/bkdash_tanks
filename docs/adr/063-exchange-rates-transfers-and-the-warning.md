# ADR-063 — Exchange rates are history, a transfer derives its second amount, and the warning never blocks

- Status: Accepted
- Date: 2026-11-21
- Context: M5.6 (`docs/tasks/m5.md`), `docs/design/10-finance.md`
  (`exchange_rates`, `account_transfers`, rule 4), `docs/design/12-events.md`

## Context

Two currencies are in play: a base currency for reporting and one secondary
currency for trade. Three questions had to be answered before the ledger could
move money between them.

## Decision

1. **A rate is a row, not a setting.** `exchange_rates` keeps every entry with
   its `effectiveAt`; the current rate is the latest row with
   `effectiveAt <= now`. A future rate can therefore be entered ahead of time
   without changing today's screens, and every document keeps the rate it was
   judged against. Each row publishes `finance.exchange-rate.updated.v1` from
   the same transaction (the outbox), which is how the gateway stays current
   without polling.
2. **The base currency has no rate.** `set` refuses it (`base_currency`): it is
   worth one of itself, and a stored `1` would be a number someone could later
   edit into a wrong one.
3. **A transfer derives its second amount.** The message carries the source
   amount and optionally a rate; the destination amount is computed, not
   trusted, so two amounts can never disagree. One side of a cross-currency
   transfer must be the base currency — that is the only direction the rate
   describes — and anything else is `unsupported_currency`. With no stored rate
   and none supplied it is `missing_rate`; the gateway can prefill the current
   one so an operator does not have to remember it.
4. **The exchange writes two entries, the void writes two mirrors.** Negative
   `TRANSFER` on the source account (its currency), positive on the destination
   (its currency), both signed with `amountBase` in the base currency, in one
   transaction with the transfer row. The void claims the transfer with a
   conditional update and writes the negation of each, pointing at the original
   through `reversalOfId`; the ledger stays append-only.
5. **The warning is a header, never a refusal.** The gateway caches the official
   rate per currency — primed over `finance.exchange-rates.current` at boot and
   refreshed by the consumer of `finance.exchange-rate.updated.v1` — and when a
   document's `fxRate` deviates from it beyond `GATEWAY_RATE_DEVIATION_WARN_PERCENT`
   (default 5%) it adds `X-Rate-Deviation-Warning` with both values. A rate is a
   business decision (a negotiated or parallel-market rate) and the gateway is
   not the place to block money; it only makes the deviation visible. An
   uncached currency produces no warning — the gateway never guesses.

## Consequences

- A rate change is auditable: the rows are the history, and the event is how
  every consumer learns about the newest one.
- Reports convert through the rate stored on each document (M5.9.1), not through
  today's rate, so a period's numbers do not move when the market does.
- A third currency needs its own rate rows; until then a payment without an
  account in it goes to the DLQ (rule 4), and a transfer involving it needs an
  explicit rate or a base side.
- The gateway's cache is disposable by design: a restart re-primes it from
  finance, and an empty cache means no warnings, not wrong ones.
