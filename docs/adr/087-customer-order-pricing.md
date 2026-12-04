# ADR-087 — The server prices a customer order from the official rate

- Status: accepted (P0.3)
- Date: 2026-12-04
- Supersedes: nothing. Closes the open question in `p0.md` P0.3 step 1.

## Context

A customer order can be placed in the secondary currency while the ledger and
the price lists are in the base currency. Something has to convert, and the
mobile audit found the question unanswered: the app had a `fxRate` field on the
order body, which meant the client could choose the rate it was charged at.

Two shapes were possible:

1. **the server converts** with the official rate that is current at the moment
   the order is priced, and the client sends no rate at all;
2. **the client sends its rate**, and a customer-scoped read route
   (`GET /v1/exchange-rates/current`, narrow permission) exists so the app can
   obtain the number it is about to send.

## Decision

**The server converts. The client sends no rate.**

- `POST /v1/me/orders` refuses `fxRate` with `422 forbidden_field` (P0.5), so a
  client cannot price itself even by accident.
- The conversion uses the rate the finance service owns: the latest row with
  `effectiveAt <= now` (`exchange_rates` of `10-finance.md`), read through the
  gateway's own `ExchangeRateCache`, which is already primed at boot and kept
  fresh by `finance.exchange-rate.updated.v1`.
- A quote the customer saw a moment ago can therefore differ from the order
  that was written if a rate landed in between. That is the intended
  behaviour — the order is priced at the instant it is recorded — and it is
  why the order stores the rate it used (`orders.fx_rate`) instead of
  recomputing it later.

The alternative was rejected for three reasons:

- **it is a pricing surface in the client.** A rate the client sends is a
  discount the client grants itself; guarding it would need a tolerance check
  that produces support tickets instead of refusals.
- **it duplicates finance's state in the app.** The cache is already in the
  gateway, kept current by the event; a second copy in the app can be stale in
  a way nothing detects.
- **it needs a new permission.** A customer-scoped rate route is a new
  permission and a new customer-visible surface for a number the app does not
  need to know.

## Consequences

- The app shows a converted price only after the server prices it; a draft in
  the client is not a quote. Screens show the base-currency price and mark the
  converted one as \"at the rate applied on save\".
- `GET /v1/exchange-rates` (history) and `GET /v1/exchange-rates/current` stay
  back-office routes: they require `finance:read`, the same permission the
  finance screens already use. A sales reader does not get them — the rate it
  needs is embedded in the priced documents it already reads, and an
  \"either permission\" guard is a separate decision about how the permission
  catalog composes (the guard ANDs its list today).
- A rate change is auditable: `finance.exchange-rate.updated.v1` per recorded
  rate, and the order keeps the rate it was priced with.
- There is no customer-scoped rate route. If a future screen genuinely needs
  one (a currency picker that must show a live price before ordering), it is a
  new task with its own permission, not an extension of this one.

## Verification

`apps/finance/src/rates/rates.service.spec.ts` (10 tests) covers the log the
back office reads: keyset paging, page bounds, the `from`/`to` range, the
cursor's round trip and its rejection of foreign values. The `fxRate`
refusal is covered by `apps/gateway/src/sales/me.forbidden-fields.spec.ts`
(P0.5).
