# ADR-023 — Inventory catalogue: items, categories and the resolve contract (M2.2)

Status: accepted (M2.2).

## Context

M2.1 gave the inventory service its tables. M2.2 gives it the first business
surface on top of them: item categories, items with their tank specs, the
catalogue search, archival, and the `inventory.items.resolve` request that
procurement, production and sales use when they create a document
(docs/design/12-events.md). The tables fix most of the shape; the questions
this ADR answers are the ones the design leaves to the implementation.

## Decisions

**1. Authorization is the gateway's, the actor is the service's.**
`inventory:read` / `inventory:write` are catalog permissions
(libs/common/src/permissions.ts) carried in the JWT and checked by the gateway
guard (M2.11). Inventory has no `users` table by design (03-common-tables.md),
so re-verifying a permission inside the handler is impossible without calling
auth on every write — and the gateway already did it before publishing the
message. Every write message carries `actor: { userId }`, which the service
uses for `createdBy` / `updatedBy` and for the event actor, never for a
decision. This is the opposite of auth's ADMIN rule, where auth owns the
users table and therefore re-checks; the difference is data ownership, not
strictness.

**2. `resolve` is a single-item RPC with `archived` as its own reason.**
The catalog row says "validate items and return the snapshot"; a document
creation needs the snapshot of one item at a time and an error it can render.
`{ ok: false, reason: 'archived' }` tells the caller "this SKU exists but was
removed" instead of the indistinguishable `not_found`. A batch variant would
need partial-failure semantics the design does not describe.

**3. `allowNegative` is derived from `type` at creation.**
docs/design/05-inventory.md: "Default true for materials and fuel, false for
finished goods and accessories". The column has no database default (ADR-022);
the service applies the rule (`RAW_MATERIAL`/`CONSUMABLE` → true, otherwise
false) unless the caller passes an explicit value, which the contract allows
because a specific material may be managed differently.

**4. `sku` and `unitCode` freeze on the first movement; `type` never changes.**
The ledger snapshots neither the SKU nor the unit, and every document that
referenced the item would silently change meaning. The service answers
`sku_immutable` / `unit_immutable`. Two practical consequences: adding a
movement is what freezes them (an item created five minutes ago is still
editable), and `type` is absent from the update contract altogether — moving
an item between "tank" and "material" would orphan its `tank_specs` row.

**5. Archiving is the only removal, and it is idempotent.**
`items.isActive = false`; rows are never deleted because movements,
reservations and adjustment lines point at them. Archiving an archived item
answers `{ ok: true }` without a second event (the auth `set-status`
precedent): the caller asked for an end state, and it already holds.

**6. Optimistic locking is offered, not required.**
`items.version` exists (M2.1). `update` accepts an optional `expectedVersion`;
a mismatch answers `version_conflict`. It is optional because the gateway's
edit screen (M2.11) decides whether it sends one; the column is bumped on
every write either way, so a client can start using it without a migration.

**7. Categories publish no event.**
A category is a display grouping; nothing downstream keys off it. The item
rows already announce themselves through `inventory.item.changed.v1`, whose
data is exactly the catalog's list (itemId, changeType, sku, name, type,
unitCode). `categoryId` is deliberately absent: the consumers mirror SKU and
name for display, not the grouping.

**8. Search is `contains` over name, nameEn and SKU, case-insensitive.**
The trigram GIN index of M2.1 serves it. `list` also filters by the tank
facets (`capacityLiters`, `color`) through the 1:1 `tank_specs` relation — the
screen the design describes groups capacities and colors, and a filter that
needs a join is cheaper than a denormalised column.

**9. Handlers are `async` even when they only parse.**
Parsing throws synchronously; an async body turns that into a rejection, which
is what the RpcServer's promise chain expects. A sync throw escapes the
`serve` callback and would surface as an unhandled exception instead of the
`{ error }` reply.

## Consequences

- Sales and the gateway can mirror the catalogue from events alone; no
  synchronous call is needed to render a line's SKU and name.
- A document that creates against an archived item gets a typed `archived`
  answer and can show "this item is no longer available" without a second
  lookup.
- The SKU of an item with history is permanent. Correcting a typo means
  creating a new item and archiving the old one — visible in the ledger,
  which is the intent.
- The permission strings exist but are unenforced until M2.11 wires the
  gateway; that is the plan of record, not an oversight.
