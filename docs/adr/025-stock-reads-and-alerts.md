# ADR-025 — Stock reads, availability and the low-stock alert (M2.5)

Status: accepted (M2.5).

## Context

M2.3 made every quantity change a ledger row; M2.4 added the correction
document. M2.5 is the question "what is there now, and what happened?", plus
the single event the inventory service owes another service: the low-stock
alert. Three reads (`inventory.stock.balances.list`,
`inventory.stock.ledger.list`, `inventory.availability.check`) and rule 5 of
docs/design/05-inventory.md.

## Decisions

**1. The reads are raw SQL, not the Prisma query builder.**
`available` is `on_hand - reserved` and `lowStock` compares `on_hand` with
`min_stock_level`; neither is a column, and the design forbids storing
`available`. Prisma cannot filter on a computed comparison, so a
`lowStockOnly` page would have to be fetched and trimmed in memory — with a
total that no longer matches. Both reads therefore run one `SELECT` and one
`COUNT` over the same `WHERE` string, so the page and `total` can never
disagree. The pattern is escaped (`%`, `_`, `\`) before it reaches `ILIKE`,
and the `pg_trgm` index on `items.name` still serves the search.

**2. A balance row may not exist yet, and that is not an error.**
An item with no movement has no `stock_balances` row (the engine creates it on
first touch). The reads `LEFT JOIN` and `COALESCE` to zero, so the catalogue
screen shows every active item with `0 / 0 / 0` instead of hiding new items.
`lowStock` stays false when `minStockLevel` is null: an item without a
threshold cannot cross it.

**3. `costs:read` hides the KEY, not the value.**
docs/design/04-auth.md says `costs:read` unlocks cost and margin fields "in
every service". The gateway verifies the JWT and forwards the caller's
permission claims in `permissions`; the service only shapes the response.
Without the claim, `avgCostBase`, `valueBase`, `unitCostBase` and
`avgCostAfter` are omitted from the JSON entirely (not `null`, not `0`), so a
client cannot confuse a hidden cost with a stored zero. Each response also
carries `costsVisible` so the UI can hide the column instead of rendering
blanks. Authorization itself remains a gateway decision (M2.11), the M2.2/M2.4
posture: inventory has no users table.

**4. `inventory.availability.check` is advisory, per line, and typed.**
It answers `onHand`, `reserved`, `available`, `requested` and `sufficient`
per requested line plus `allSufficient`, so sales or the gateway can warn
before confirming. It does not lock, reserve or decide: 12-events.md says the
final decision belongs to inventory at confirmation, under the balance lock.
An id that does not exist is `{ ok: false, reason: 'unknown_item', itemIds }`
— never a silent zero that would read as "out of stock". `requested` is
echoed normalised (`"6.0"` → `"6"`) so a caller can compare strings.

**5. The alert is a latch on the balance, published inside the movement's
transaction.**
Rule 5 asks for one alert per crossing. `lowStockAlertedAt` is that latch:
when an applied movement leaves `on_hand < minStockLevel` and the latch is
empty, the engine sets it and writes `inventory.stock-low.v1` through the
transactional outbox — same transaction as the movement, so the alert cannot
exist without the stock change that caused it, nor the movement without its
alert. Falling further writes nothing (the latch is set). Recovering to
`on_hand >= minStockLevel` clears the latch, which is what makes the NEXT
crossing alert again. The comparison is on `on_hand` (not `available`),
exactly as the design words it: reservations are a sales concern, not a
physical shortage.

**6. The engine owns the alert; no writer can forget it.**
`StockEngine` takes an optional `OutboxService` that defaults to a working
instance (the class is stateless). Adjustments, purchase and sales consumers
therefore publish the alert without wiring anything. `causationId` is the
movement that crossed the threshold and `actor` is empty (`{}`): the alert is
the ledger speaking, not a user.

**7. The ledger orders by `occurred_at DESC, id DESC`.**
`occurred_at` can tie (a batch applies movements in one millisecond); ids are
UUIDv7, so the tie-break is insertion order. Business dates are inclusive on
both ends and compared as dates, not timestamps — a `from`/`to` pair is a
business-day range.

## Consequences

- The gateway (M2.11) can implement `/v1/stock/*` without new service code:
  three queues, one shape each.
- `notification` can consume `inventory.stock-low.v1` with `{ itemId, sku,
  onHand, minStockLevel }` and no follow-up call.
- Cost fields are a response concern in one place per read, so the
  `costs:read` rule has a single implementation per endpoint.
- The reads never take a lock: they can see a balance mid-transaction only as
  a committed value, and `available` is consistent with `on_hand`/`reserved`
  from the same snapshot.
