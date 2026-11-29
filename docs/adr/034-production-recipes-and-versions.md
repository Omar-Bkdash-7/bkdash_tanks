# ADR-034 — Production recipes and versions (M3.2)

Status: accepted (M3.2).

## Context

M3.1 gave production its schema and equipment. M3.2 adds the recipe
(`boms` + `bom_lines`): create a DRAFT with material lines, activate it so it
becomes the one the runs use, and show a product's recipe and all its
versions (07-production.md). The next task, M3.3, builds runs out of these
recipes; M3.4 prices them.

## Decisions

**1. Recipes are versions of one document, not editable rows.**
`boms` has `(itemId, version)` unique and `status` in `DRAFT`, `ACTIVE`,
`ARCHIVED`. Creating a recipe allocates the product's next version
(`max(version) + 1`). Editing is allowed on a DRAFT only; an ACTIVE recipe is
history, so a change is the next version. This is what lets
`production_run_outputs.bomId` stay truthful forever: the run keeps pointing
at the version it used, which the activation of a newer version turns
ARCHIVED rather than rewriting.

**2. Activation archives the previous ACTIVE row in the same transaction.**
The order is archive-then-activate, because the migration's partial unique
index (`boms_one_active_per_item`) permits one ACTIVE row per product and
would refuse the new row while the old one is still ACTIVE. The transaction
locks the target row (`SELECT ... FOR UPDATE`) so two concurrent activations
serialise instead of both archiving and both activating. Activating an
already ACTIVE recipe answers the same snapshot (idempotent); activating an
ARCHIVED one is `archived` — un-archiving would be a second active version.

**3. Version allocation retries on a unique collision.**
Two drafts created in the same instant both read `max(version)` and derive
the same number; the unique `(item_id, version)` refuses the loser, which
retries (three attempts). A serializable transaction or an advisory lock
would also work; the retry is smaller and keeps the create path free of raw
SQL, and the collision window is two people entering one product's recipe at
the same moment.

**4. Inventory is asked, and its refusals are distinguished.**
`inventory.items.resolve` supplies the finished product's and every
material's SKU, name and unit, stored as snapshots on the row
(02-conventions.md "Cross-service references"). An item that does not exist is
`unknown_item`; an ARCHIVED item is `archived_item` — deliberately separate,
because the user's fix differs (create the item vs restore or replace the
material), and because the M3.2 verify item is exactly this refusal. The
service reports the offending ids in `itemIds` so a screen can highlight the
line instead of re-deriving it.

**5. Lines are validated before the transaction and snapshotted from it.**
A duplicate material is refused as `duplicate_material` before any insert
(the unique `(bomId, materialItemId)` is the backstop), quantities are
positive dec(18,6) and `wastePercent` is below 100 in both the contract and
SQL. An update replaces the draft's lines wholesale — a draft is the only
editable state, so there is no partial-line edit to reconcile.

**6. Reads answer the whole recipe.**
`get` returns the recipe with its lines; `list` filters by `itemId` and
`status` and orders by `(itemId, version desc)`, which is exactly "show a
product's recipe and all its versions" — one call, newest first, with the
ACTIVE one first for that product.

**7. Same runner, one more RPC client.**
The recipes call inventory synchronously, so the runner now starts an
`RpcClient` (Direct Reply-To) next to its `RpcServer` and hands an
`InventoryItemsResolver` to the service. The service depends on the
`ItemsResolver` interface, so its tests use a stub catalogue and need no
broker — the procurement pattern (ADR-028).

## Consequences

- M3.3 plans a run from the product's ACTIVE recipe and stores the version it
  used on each output; a later activation cannot change a run already made.
- M3.4 has `quantityPerUnit` and `wastePercent` per line, so `plannedQty =
  quantityPerUnit x (good + reject) x (1 + waste/100)` is derivable without a
  schema change.
- Archiving is one-way: a replaced recipe is restored by activating it again
  only if it is still DRAFT; otherwise the next version is created — the
  history of what was produced stays intact.
