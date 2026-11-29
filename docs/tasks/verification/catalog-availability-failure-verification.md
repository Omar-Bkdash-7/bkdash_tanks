# Verification — an unknown item is not an outage in /v1/me/catalog

Scope: `MeController.availabilityOf` and the two e2e tests that tell the two
failures apart.

## The wrong answer that was there

Inventory's `inventory.availability.check` answers either lines with balances
or `{ ok: false, reason: 'unknown_item', itemIds: [...] }`. The gateway treated
every `!ok` as "no balances for anybody" and returned an empty map, so **every**
catalog row came back `availability: null` — the catalog of a store with
nothing in stock, rendered during what might be a healthy service that simply
did not recognise one archived item.

A transport failure was already a 502 (`DomainRpcClient`: broker error,
timeout or contract violation → `BadGatewayException`), so the two cases were
not equally wrong — but the refusal path lied for the whole page.

## What it does now

| situation | answer |
| --- | --- |
| inventory knows every item | 200, a balance per item |
| inventory does not know some ids (`unknown_item`) | 200; the call is **retried without those ids**, so the items it does know keep their real balances, and only the refused ids are `null` |
| inventory does not answer at all (timeout, broker, contract violation) | **502**, no catalog body — unknown is never rendered as unavailable |
| inventory names ids even after the retry dropped them | the remaining ids are the `null` lines (a bounded loop, three rounds) |

## e2e (`apps/gateway/test/sales-routes.e2e-spec.ts`, 10/10)

`keeps one unknown item beside the rest of the catalog` — a price row is written
straight into the sales schema for an item inventory never had (the price-list
route would refuse it: it resolves names through inventory). `GET
/v1/me/catalog` → 200 with **two** items: the ghost's `availability` is `null`,
the real item's is not null and `available > 0`. One stale row no longer blanks
the page.

`answers 502 when inventory is silent, instead of an empty shelf` — the
inventory app is closed (no consumer on `inventory.availability.check`), the
RPC times out after 15 s and the route answers **502**, with no `availability`
in the body at all.

## Gates

typecheck 0 · lint 0/0 (409 files) · the sales e2e file 10/10 (exit 0, the 502
test taking the 15 s RPC timeout).

## Not checked

- The gateway image in the dev cluster was not rebuilt after this change: it
  predates the `/v1/me` routes entirely, so the behaviour verified here is the
  source, not the deployed pod.
- Only the `unknown_item` refusal is exercised; another refusal reason would
  currently reach the same retry loop and end as `null` lines, which the
  contract does not produce today.
