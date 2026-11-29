# ADR-041 — Sales customers, price lists and price resolution (M4.2)

Status: accepted (M4.2).

## Context

M4.1 gave sales its schema and seed. M4.2 is the master data every later
document reads: customers (with the credit limit and the price list that rule 1
of 08-sales.md depends on) and price lists with one price per (item, currency,
quantity tier). Orders (M4.4) price their lines from here, invoices (M4.6)
check the credit limit that lives on the customer, and the customer app
(M4.11) shows the customer their own prices.

## Decisions

**1. Ten queues, five per aggregate.**
`sales.customers.create|update|get|list` and
`sales.price-lists.create|update|get|list|items.upsert|items.remove`. Items are
never replaced through `price-lists.update`: replacing a list of tiers would
turn a one-price edit into a delete-and-recreate, and the audit trail would
lose which tier changed. `update` changes the list's own fields only.

**2. The customer's price list must exist.**
A `priceListId` is checked before the write and refused as
`unknown_price_list`. The alternative — letting the FK say P2003 — reaches the
caller as a transport error, and the gateway would have to guess. `update`
checks it too, including the explicit `null` (which clears it) versus an absent
field (which leaves it).

**3. Status is a lifecycle, and MERGED is a tombstone.**
`create` defaults to `ACTIVE` (staff master data is usable immediately) and
accepts `PENDING_APPROVAL` for the self-registration path of M4.3.
`update` refuses a `MERGED` record with `merged_customer`: the `userId` now
lives on the merge target (rule 6), and editing the dead row would resurrect
it. The list hides MERGED rows unless `includeMerged` asks for them.

**4. Two unique constraints, two answers.**
`code` and `userId` are both unique on `customers`. P2002 is mapped by the
constraint the error names: `duplicate_code` or `duplicate_user`. A caller
cannot fix a duplicate by retrying, so both are business refusals rather than
exceptions.

**5. One default price list, switched inside the transaction.**
Making a list the default first clears the previous default
(`updateMany where isDefault`), then sets the new one — in one transaction. The
partial index `price_lists_one_default` of M4.1 therefore never turns a
legitimate "this is now the default" request into a P2002, and a rollback
leaves the old default in place. Creating a list that is `isDefault: true`
takes the same path.

**6. Price rows carry inventory's snapshot, never the caller's.**
Every write resolves its items through `inventory.items.resolve` (the M2.2
contract, the same `RpcClient` pattern production uses for recipes) and stores
the returned `sku` and `name`. `archived` stays distinct from `not_found` in
the answer (`archived_item` / `unknown_item`): an archived item can be
restored, so the price is worth keeping and the message is actionable. A price
list create resolves every distinct item once, before the transaction, so a
refusal writes nothing.

**7. The consumer keys on `item_id`, not on a price row.**
`inventory.item.changed.v1` updates `price_list_items` by `item_id`
(`sales.inventory` queue, `IdempotentConsumer`, `processed_messages`). One
rename therefore refreshes the item in every list, every tier and every
currency. The price is untouched — a rename is not a price decision — and
ARCHIVED items keep their prices, because restoring the item must not lose
them. Redelivery is harmless twice over: the dedupe table and an idempotent
UPDATE.

**8. `audit_trail` covers credit limits and prices, and nothing else.**
A new helper (`apps/sales/src/audit/audit-trail.ts`) writes the row on the
caller's transaction, so the audit entry and the change commit together.
Records:

- `Customer` CREATE when a limit is granted at entry, UPDATE when
  `creditLimitBase` changes (Decimal comparison: `1000` and `1000.00` are the
  same), UPDATE when a different price list is assigned (it changes what the
  customer pays);
- `PriceListItem` CREATE, UPDATE with `{ unitPrice: [old, new] }` and DELETE —
  an upsert that changes no price writes no audit row, so the trail is a list
  of decisions rather than of saves.

A rename through the consumer writes no audit row; it changes a display
snapshot, not a price.

**9. Price resolution is a pure function.**
`resolvePrice(tiers, { itemId, currency, quantity })` returns the highest
`minQty` at or below the quantity, per (item, currency), using `Decimal` so a
tier boundary is exact. A quantity below the first tier returns `null` rather
than the first tier's price: the caller decides whether to refuse the line or
to override it with `sales:override-price` (M4.4). The function takes the tiers
it is given and never queries, which is what makes the tier/currency matrix a
unit test instead of a database test.

**10. Sales still publishes no event.**
Its first one is `sales.order.requested` (M4.4), which brings the outbox
worker the way M3.3 did for production. The runner therefore asserts the
events exchange and binds a consumer only; there is no publisher yet.

## Consequences

- M4.4 prices an order line by reading the customer's list (or the default)
  and calling `resolvePrice`; a line with no price needs `sales:override-price`
  or a price list row.
- M4.6's credit check reads `customers.creditLimitBase` and the ledger; both
  audited paths already write `audit_trail`.
- M4.11's `/v1/price-lists` routes map one-to-one onto these queues, and the
  customer app's catalog is the price list resolved per item.
- A rename in inventory lands in sales without a cross-service read at display
  time.
