# ADR-027 — Purchase invoice lifecycle (M2.7)

Status: accepted (M2.7).

## Context

M2.6 gave procurement its tables and suppliers. M2.7 is the document itself:
a draft built from inventory snapshots, a confirmation that turns it into
stock and debt in one transaction, and a cancellation that reverses both. The
design (06-procurement.md, flow 2 of 13-flows.md) is explicit that
confirmation does NOT wait for inventory: the event is the hand-off, and M2.8
will report APPLIED/FAILED back.

## Decisions

**1. `PUR-YYYY-NNNNNN` is taken inside the create transaction.**
`nextDocNo(tx, 'PUR', year)` allocates from `document_sequences` on the same
transaction client that inserts the invoice, and `formatDocNo` formats it. The
year is the invoice's business year (`invoiceDate`), not the wall clock: an
invoice entered late for December must still be numbered in December. A failed
create rolls the counter back with the invoice, so there is no gap.

**2. Money is configured at boot from the environment pair, exponents from ICU.**
`libs/money` refuses to work until `configureMoney` has run and forbids a
hard-coded currency table. The environment carries `BASE_CURRENCY` and
`SECONDARY_CURRENCY` but not their exponents. `apps/procurement/src/money/
configure.ts` therefore asks ICU (`Intl.NumberFormat`) for the ISO 4217 minor
units of the two configured codes — SYP → 3, USD → 2, JPY → 0 — and throws for
an unknown code. No currency is listed in this repository, and the pair is the
one the deployment validated.

**3. The line arithmetic goes through `libs/money`, the widths are the columns'.**
`lineTotal = quantity × unitPrice` at the document currency's decimals via
`lineTotal(new Quantity, new Money)`; the discount is subtracted as `Money`
(currency-safe); `unitCostBase = (lineTotal / quantity) × fxRate` rounded to
dec(18,6); `subtotal`/`total` come from `documentTotals`, and `totalBase` from
`toBase` at the base currency's decimals. Every stored value is the same number
the event carries, so inventory can never price differently from the document.
A discount larger than the line is `invalid_line` rather than a negative line.

**4. Item snapshots come from an injected resolver.**
`PurchaseInvoicesService` depends on `ItemsResolver` (one method), not on
RabbitMQ: the service asks for `{ itemId, sku, name, unitCode }` per distinct
item and stores it on the line. In production the runner wires
`InventoryItemsResolver`, an `RpcClient` request to `inventory.items.resolve`
(12-events.md, the one synchronous call procurement makes to inventory); the
integration tests inject a map, so the whole lifecycle is verified without a
broker. An item that inventory does not know (or has archived) is
`unknown_item` with the ids, never a line without a snapshot.

**5. Confirmation is one transaction and three writes plus the status flip.**
Inside `$transaction`: `SELECT ... FOR UPDATE` on the invoice row (the
double-confirm race), the status/version checks, then:

1. `status = CONFIRMED`, `inventoryStatus = PENDING`, `confirmedAt/By`,
   `version + 1`;
2. a `supplier_ledger_entries` row `INVOICE` with `amount = total`,
   `baseAmount = totalBase`, `businessDate = invoiceDate` and
   `idempotencyKey = PURCHASE_INVOICE:{id}:INVOICE`;
3. a `status_history` row DRAFT→CONFIRMED;
4. the outbox row `procurement.purchase-invoice.confirmed.v1` with the line
   `unitCostBase` values.

All four commit together or none do. The test that makes the outbox throw
proves the rollback: no ledger row, no event, the invoice still DRAFT.

**6. Cancel reverses rather than deletes.**
A CONFIRMED invoice gets `INVOICE_CANCEL` with `amount = -total`,
`baseAmount = -totalBase`, `reversalOfId` pointing at the `INVOICE` entry, its
own idempotency key `...:CANCEL`, `CANCELLED` + `cancelledAt/By/cancelReason`,
a CONFIRMED→CANCELLED history row and
`procurement.purchase-invoice.cancelled.v1`. It is refused when the invoice is
not CONFIRMED and when an active allocation exists (rule 2): the payment is
voided first, never an invoice cancelled under a payment.

**7. `confirm` is idempotent by state, not by key.**
There is no `Idempotency-Key` column on the document; the row status is the
guard. A second confirm answers `not_draft` and writes nothing — the test
asserts exactly one ledger row and one event. HTTP-level idempotency
(`idempotency_keys`, 02-conventions.md) arrives with the gateway in M2.11,
where the header exists.

**8. A draft is editable wholesale; a confirmed document is not.**
`update` replaces the lines (delete + recreate, keeping `lineNo` = array
position) and re-prices everything whenever the lines, the currency or the
fxRate change — `unitCostBase` depends on all three. Only a DRAFT is
editable; `expectedVersion` is optional but checked when supplied.

## Consequences

- M2.8 only has to consume two events and update `inventoryStatus`; the
  document, the ledger and the totals are already correct.
- A purchase invoice in the secondary currency has its `unitCostBase` in BASE,
  which is exactly what the weighted average needs — verified against the
  manual calculation (900 / 10 × 1,500 = 135,000).
- The supplier ledger's `amount` is signed and per currency; cancelling
  restores the balance by adding the negative of the original entry, never by
  updating it.
- `inventoryStatus` starts as `NOT_REQUIRED` for drafts and becomes `PENDING`
  on confirmation, so a screen can tell "never sent" from "waiting".
