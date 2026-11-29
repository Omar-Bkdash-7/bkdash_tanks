# ADR-022: The inventory schema and its units seed (M2.1)

## Status

Accepted

## Context

M2.1 (docs/tasks/m2.md) opens the inventory service:

> - Generate the `inventory` service. Prisma schema for `units`,
>   `item_categories`, `items`, `tank_specs`, `stock_balances`,
>   `stock_movements`, `stock_reservations`, `stock_adjustments`,
>   `stock_adjustment_lines` plus the common tables, exactly as in
>   05-inventory.md.
> - Migration with CHECK constraints (quantity not zero, `reserved` >= 0) and
>   a pg_trgm index on the item name.
> - Seed the units (KG, TON, L, PCS).
>
> Verify: `npm run db:migrate -- inventory` succeeds; an integration test
> rejects a zero-quantity movement and a duplicate `idempotencyKey`.
>
> Design: 05-inventory.md, 03-common-tables.md

What exists already: the service generator and the multi-file schema pattern
of ADR-002 (`schema.prisma` carries generator + datasource, `common.prisma` is
synced from the root, per-service models live in their own file); the six
common tables of 03-common-tables.md; the auth precedent for a `pg`-based,
idempotent seed (M1.1); and the migration style where anything Prisma cannot
express is hand-written SQL inside the migration (02-conventions.md).

## Decisions

### 1. The design is transcribed literally; only three things are invented

Every column, default, enum member and index of 05-inventory.md is in
`apps/inventory/prisma/schema/inventory.prisma`. Three details were not
literally specified and were decided here:

- `items.allowNegative` has no database default. The design says "default true
  for materials and fuel, false for finished goods and accessories", which is
  a rule about the item's *type*, not a constant: the service derives it at
  creation (M2.2), and a database default would make one type silently wrong.
- `stock_reservations.status` defaults to `ACTIVE`, the only state a new
  reservation can have.
- `stock_movements.occurredAt` defaults to `now()`, because every append is an
  event that just happened; callers may still pass an explicit instant when
  replaying history.

### 2. Everything Prisma cannot declare is hand-written in the migration

02-conventions.md says CHECK constraints and partial unique indexes are
written as SQL inside the migration. M2.1 needs three such rules:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX "items_name_trgm_idx" ON "items" USING gin ("name" gin_trgm_ops);

ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_quantity_non_zero" CHECK ("quantity" <> 0);
ALTER TABLE "stock_balances"
  ADD CONSTRAINT "stock_balances_reserved_non_negative" CHECK ("reserved" >= 0);
```

The migration was generated with `prisma migrate dev --create-only --name init`
and then extended, so the generated part is exactly Prisma's own output and the
hand-written part is a clearly delimited block appended to it. `pg_trgm` is a
trusted extension since PostgreSQL 13, so the database owner (the service's own
user in every environment) can create it without a superuser — which is what
makes the index deployable through the same migration job the other services
use.

The CHECK constraints are named, not anonymous: the integration test asserts on
`stock_movements_quantity_non_zero` and
`stock_balances_reserved_non_negative`, and a named constraint makes a
production error message readable ("violates check constraint
stock_movements_quantity_non_zero") instead of "violates check constraint
stock_movements_quantity_check".

### 3. The movement's reversal is a real self-relation

`stock_movements.reversalOfId` is documented as an FK to the same table. It is
modelled as a named Prisma self-relation (`MovementReversal`) with an index on
the column, so the "index every foreign key" rule holds and M2.3 can load a
movement and its reversals without a raw join. A plain `String?` would have
been simpler and would have let the database accept an id that points nowhere.

### 4. The seed is four rows over `pg`, not a Prisma script

Same shape as the auth seed (M1.1) and for the same reasons: the generated
client is TypeScript that a bare `node` cannot import, the seed must run in a
container and in CI without a build, and `pg` is already a production
dependency. It is idempotent by `ON CONFLICT (code) DO NOTHING`, so a second
run never rewrites a display name an operator has edited.

The unit names are Arabic in the `name` column (the column the UI shows) with
the English in `name_en`, which is the design's shape for every named master
row — the same way the Arabic e-mail templates of M1.3 carry Arabic literals.

### 5. What this task deliberately does not add

- No stock engine, no movement rules, no balance locking: M2.3 owns
  `StockEngine.apply`.
- No item/category/tank CRUD, no search endpoint, no permissions beyond the
  tables: M2.2.
- No `inventory:*` permission constants in `libs/common`: they arrive with the
  routes that require them (M2.2/M2.11), so the catalog never lists a
  permission nothing enforces.

## Consequences

- `npm run db:migrate -- inventory` creates 15 tables (nine inventory + six
  common), the pg_trgm extension, the trigram index and the two CHECK
  constraints in one migration.
- The integration test proves the constraints are real database rules, not
  service conventions: a zero-quantity movement and a duplicate
  `idempotencyKey` fail at the database even when written through the Prisma
  client.
- `stock_balances` still has no database-level protection for a negative
  `onHand` on `allowNegative = false` items: the design puts that inside the
  transaction in M2.3, because it depends on the item's policy.
- The schema folder keeps the multi-file layout, so M2.2/M2.3 can add models
  without touching `schema.prisma` or `common.prisma`.

## References

- `docs/design/05-inventory.md`, `docs/design/03-common-tables.md`,
  `docs/design/02-conventions.md`
- ADR-002 (multi-file schema, generated client, hand-written SQL)
- `apps/inventory/prisma/schema/inventory.prisma`,
  `apps/inventory/prisma/migrations/*_init/migration.sql`,
  `apps/inventory/prisma/seed.mjs`, `apps/inventory/test/schema.int-spec.ts`

---

**Date**: 2026-11-16
