# ADR-005: libs/money — Money/Quantity over decimal.js and the Document Arithmetic (M0.9.1)

## Status

Accepted

## Context

M0.9.1 introduces `@bkdash/money`, the decimal foundation every later amount
rides on (invoices, payments, stock, reports). The design sketch lives in
`docs/design/16-libs.md` ("money"), with the two-currency model and the
rounding row in `docs/design/02-conventions.md`. The design fixes the
contract — `Money` + `Quantity` over decimal.js, add/subtract throw on
mismatch, ROUND_HALF_UP to the currency's decimals, exponents from
configuration (`BASE_CURRENCY` / `SECONDARY_CURRENCY`, ISO 4217 exponent),
unknown currency throws, no hard-coded list, no fallback, global precision
and rounding, decimals serialize as strings, `lineTotal`,
`documentTotals(currency, lines, discount, delivery, tax)` (empty lines
allowed), `toBase` (rounded to base decimals), `convertSettle` — but leaves
several API-shape choices open. They are recorded here because every
M1 service converts, rounds and serializes through this library.

## Decisions

### 1. Configuration surface: `configureMoney({ base, secondary })` — code AND exponent from the caller

```ts
configureMoney({
  base: { code: 'KWD', decimals: 3 },      // decimal = ISO 4217 minor unit
  secondary: { code: 'USD', decimals: 2 }, // lowercase input, trimmed + normalized
})
```

- **The exponent is configuration, not derivation.** There is no hard-coded
  currency table (16-libs.md), so nothing maps `KWD → 3`; the deployment
  states both codes and exponents. Validation: codes must be 3-letter
  ISO 4217 (`/^[A-Z]{3}$/` after trim + uppercase), exponents integers
  0..4 (the ISO range), base ≠ secondary.
- Normalization follows the ADR-003 §1 precedent (lowercase input accepted,
  stored uppercase); every lookup (`decimalsOf`, `currencyOf`, every Money)
  normalizes the same way.
- **Reconfiguration overwrites — last call wins.** A service configures once
  at boot; suites configure per file (unlike M0.8's stateless client, this
  library keeps one process-global configuration because a Money must be
  derivable from a bare string at any point where it is constructed).
- Before any configuration the whole currency universe throws
  (`currency configuration missing — call configureMoney first`): there is no
  fallback, and the first describe of the unit suite pins that state.
- `currencyOf(code)` returns the canonical
  `{ code, decimals }` or throws `unknown currency "EUR" — configured
  currencies: KWD (3 decimals), USD (2 decimals); there is no fallback` —
  the error names the whole configured universe on purpose (ops can see what
  is legal without reading config).

### 2. The `Money` invariant: construction AND every operation round HALF_UP to the currency scale

A `Money` ALWAYS denotes a value at its currency's minor-unit scale. Both
the constructor and `add`/`subtract` apply
`toDecimalPlaces(decimals, ROUND_HALF_UP)` (ties away from zero). Two
test-visible consequences — both caught during verification and kept as
spec examples, because callers must reason this way too:

- Operands beyond the scale are rounded **up-front**:
  `Money('1.345', 'USD')` is 1.35 before any arithmetic, so
  `Money('1.345', 'USD').add(Money('2.655', 'USD'))` is **4.01**, not 4.00.
- Products inherited rounded operands:
  `toBase(Money('1000.235', 'USD'), …)` multiplies **1000.24** by the rate —
  per-line arithmetic always sees scale-conformant inputs. (02-conventions
  treats "each line is rounded half-up to its currency decimals" as the rule
  of record; the type simply enforces the same rule on arrival.)
- `equals` compares canonical currency and exact amount (scale-safe);
  `(a − b) + b === a` holds always (at-scale differences are exact).

`decimals` is exposed on the instance (the serialization scale, §3).

### 3. `Money.toString()` is the FIXED form at the currency scale — never exponential

The naive `Decimal.toString()` is **wrong for money**: decimal.js switches
to exponential notation for large magnitudes, and the sum
9 × 10²⁴ + 999 serializes as `9.000000000000000000000999e+24`. A money
payload of `9e+24` (or `9.000000000000000000000999e+24`) is unacceptable in
a JSON body and ambiguous as a NUMERIC-column literal. Decision:

- `Money.toString()` = `amount.toFixed(this.decimals)` — the fixed form at
  the currency scale: `900000000000000000000000999.000`, `500.00`,
  `0.00`. Always parseable back, always same-scale, binary-data friendly
  (NUMERIC columns and `decimals serialize as strings`).
- `Quantity.toString()` stays the raw decimal form (`value.toString()`):
  quantities have no scale identity (`1.333` items is exact), and none of
  their magnitudes approach the exponential switch.
- The large-number unit test now asserts the exact string
  (`9` + 21 zeros + `999` + `.000`) **and** numeric equality — the original
  assertion failed twice for different reasons (exponential serialization;
  a hand-typed constant with two zeros too many), which is exactly why the
  expected operand is now COMPUTED from `'0'.repeat(...)` instead of typed.

### 4. Global decimal.js: `float-free` arithmetic carried by a side-effect module

`decimal-config.ts` (side-effect-imported by every lib module and the index)
runs `Decimal.set({ precision: 34, rounding: ROUND_HALF_UP })` once:

- **34 significant digits** — the IEEE-754 decimal128 budget: far above any
  money magnitude handled here (billions of KWD at 3 decimals is 19 digits)
  and enough that division intermediates (`base / settleFxRate`) carry
  ~20+ correct digits before the final scale rounding.
- `ROUND_HALF_UP` globally, so any explicit rounding ties to the
  02-conventions rule; 02-conventions's formula edges stay exact.
- Construction of large values is exact (Decimal parses strings of any
  length); sums verified to 28 significant digits with no drift.

### 5. Document arithmetic: per-line rounding is the rule of record — the total never re-rounds the unrounded sum

- `lineTotal(Quantity, Money)` = quantity × unit price, rounded once to the
  price currency's scale (`0.5 × 0.009 = 0.0045 → 0.01`).
- `documentTotals(currency, lines, discount, delivery, tax)` sums
  **already-rounded line Moneys** (each line must be `Money` of the document
  currency — a mismatch throws) then applies the components:
  `Σ lines − discount + deliveryFee + tax`. Empty lines are allowed and
  total to `0` at the document scale; the three components default to 0.
- The pinned example: three 0.005-USD lines total **0.03** (each line
  rounds half-up to 0.01); rounding the exact unrounded sum (`0.015`)
  instead would give 0.02. 02-conventions's rounding row ("each line is
  rounded half-up…") is what makes `documentTotals` cumulative — the lib
  implements THAT rule, not round-of-sum.
- `discount` / `deliveryFee` / `tax` accept a `Money` of the document
  currency **or a raw decimal** (string/integer/Decimal). The explicit
  `currency` parameter is what makes raw payload strings safe: they are
  wrapped and rounded with the document currency inside the call. A raw
  line is NOT accepted — per-line rounding is the caller's `lineTotal`
  responsibility, and a raw line would silently bypass it.

### 6. Conversions: `toBase` rounds at the base scale; `convertSettle` keeps the base intermediate at full precision; every rate must be > 0

- **`fxRate` = base units per ONE unit of the document currency**;
  `toBase(amount, fxRate, baseCurrency)` = amount × fxRate, rounded ONCE at
  the base currency's decimals (16-libs.md: "rounded to base decimals").
  The invoice example round-trips: 1000 SECONDARY @ 15000 →
  15,000,000 BASE.
- **`convertSettle(tender, tenderFxRate, settleCurrency, settleFxRate)`** = 
  `tender × tenderFxRate` (intermediate, full precision — the doc specifies
  rounding only for `toBase`) then `/ settleFxRate`, and the RESULT is
  rounded once at the settle currency's scale by Money construction.
  Reference example verified: tender 7,500,000 BASE (tenderFxRate 1) at
  settleFxRate 15,000 settles exactly **500 SECONDARY**.
- Every rate must be `> 0` — the libs enforce the DB invariant
  (`fxRate > 0`, 02-conventions constraints row) at the call site with
  labelled errors (`fxRate must be > 0`, `tenderFxRate must be > 0`,
  `settleFxRate must be > 0`). Unparseable rate strings throw from the
  Decimal parser (no NaN fallback), and the property suite covers both.
- Unknown settle/base currencies throw like every other lookup
  (`unknown currency "EUR"`).
- When the document currency IS the base, `toBase(x, 1, base)` is the
  identity (covered).

### 7. `Quantity` — an exact decimal without a currency

`new Quantity(value)` keeps the decimal as given (no scale identity, no
rounding) — 1.333 items stays 1.333. Garbage input throws from the Decimal
parser (never NaN); it has `value`, `toString()` and nothing else by
design. Position semantics (quantity > 0) remain the DB CHECK's job, not
the type's.

### 8. Property tests: integers and strings only — no floating-point doubles anywhere

The M0.9.1 verify step demands generators "built from integers or strings,
never floats". The suite (`money.property.spec.ts`) satisfies it
structurally:

- `scaledString(scale)` composes decimal strings from ONE integer
  (`Math.trunc(abs / 10**scale)` + `padStart` into the fraction) — pure
  integer arithmetic, no `(n / 10**scale)` division that binary64 could
  perturb, and therefore no `fc.double()` in the file at all.
- `new Money(String(n), …)` for the model-pair property
  (`n ≤ 1e9`, `rate ≤ 1e6` keeps `n × rate ≤ 1e15` inside binary64's exact
  integer range so `String(n * rate)` is exact for the numeric-equality
  assertion).
- fast-check runs through plain `it()` + `fc.assert(fc.property(...))` —
  no additional runner package. Nine properties cover: add commutativity at
  scale, `(a − b) + b === a`, mismatch throws every time, distributivity
  with integer quantities, documentTotals accumulation, toString
  round-trip, the generalized toBase/convertSettle model pair
  (`toBase(n, R)` ↔ `convertSettle(n·R, 1, R)` exact), non-positive rates
  rejected, and the two-currency universe (a third code always throws).

## Consequences

- Any code constructing `Money` must run after `configureMoney`; services
  wire it at boot. Nothing app-side calls it yet (no service exists) — the
  first Nest wiring that touches money must install the deployment's pair
  (exponents need a configuration home at that point).
- Arithmetic on operand values beyond the currency scale rounds FIRST —
  reviewers should read `Money('1.345', 'USD')` as `1.35` (documented §2).
- `Money.toString()` is scale-padded and non-exponential; consumers who
  need the un-padded decimal use `.amount` directly. `Quantity.toString()`
  remains raw-decimal.
- `convertSettle`'s intermediate is unrounded by design — if M1 payments
  later decide the stored `baseAmount` must equal
  `toBase(tender, tenderFxRate)`, the settle derivation either divides that
  stored (rounded) value explicitly or revisits this ADR. The reference
  example is integer-exact and unaffected either way.
- The library depends only on `decimal.js` (plus `fast-check` as a dev
  dependency of the property suite) and stays Nest-free like every `libs/*`.

## References

- `docs/design/16-libs.md` ("money") — the contract of record
- `docs/design/02-conventions.md` — two-currency model, `fxRate` semantics,
  rounding row (per-line half-up), `fxRate > 0`
- `docs/tasks/m0.md` (M0.9.1 scope), `docs/tasks/m0.9.1-verification.md`
  (real output)
- `docs/adr/003-libs-common-testing.md` — config-normalization precedent
  (§1) and the lib-wiring pattern

---

**Date**: 2026-11-04
**Participants**: GLM (OpenCode agent, implementation), lab owner (approval)
