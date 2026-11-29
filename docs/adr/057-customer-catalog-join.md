# ADR-057 — The customer catalog is joined at the edge, from two owners

**Status:** accepted (M4.11)
**Context:** `/v1/me/catalog` must answer one question the platform never had
to answer before: *what can this customer buy, at what price, and is it in
stock?* The two halves live in two services that own them absolutely:

- **price**: sales, `price_list_items` of the customer's list (or the default
  one) — the same resolution an order uses, so the catalog cannot advertise a
  price the order would refuse;
- **availability**: inventory, `on_hand - reserved` — the balance the stock
  ledger maintains.

Services here do not call each other synchronously (12-events.md: the gateway
is the only RPC client). The options were:

1. **A stock read model inside sales**, fed by inventory events. A second copy
   of the balance, which is a second ledger: the thing 05-inventory.md exists
   to prevent. It would also be stale exactly when a customer is looking.
2. **A new RPC in sales that calls inventory.** Synchronous service-to-service
   coupling that the architecture deliberately avoids, and it would make sales
   the owner of inventory's answer (timeouts, retries, partial failures — in a
   pricing service).
3. **Join at the edge, in the gateway's answer.**

**Decision:** option 3. `MeController.catalog` asks `sales.catalog.items` for
the list and `inventory.availability.check` for the balances of exactly those
items (at one unit), then returns one body:

```json
{ "customerId": …, "priceListId": …, "priceListCode": …,
  "items": [ { "itemId": …, "unitPrice": "15000", "tiers": [...],
               "availability": { "onHand": "16", "reserved": "0", "available": "16" } } ] }
```

This is the **only** composition in the gateway. It is narrow on purpose: no
business rule is evaluated at the edge — the price is the list's, the balance
is inventory's, and the edge only pairs them by `itemId`. Everything else
(`/v1/me/orders`, `/v1/me/statement`, and the whole staff surface) remains the
ADR-054 derivation: a request body that is the RPC message minus what the
gateway owns.

**Consequences**

- A catalog row whose item inventory no longer knows gets
  `availability: null`, not a failed page: one stale price row must not hide
  the rest of the list.
- Availability is asked at **one unit**: the catalog answers "is there any",
  not "is there enough" — the quantity is known only when the customer picks
  one, and inventory decides then (and again at confirmation).
- Two RPCs per catalog request instead of one. Acceptable: it is a read the
  customer opens, not a hot loop, and paging is applied to the price side
  before the availability call so the second call carries at most a page.
- If sales ever needs availability for its own pricing, this ADR does **not**
  justify a copy: that would be the read model of option 1, with its own ADR.
