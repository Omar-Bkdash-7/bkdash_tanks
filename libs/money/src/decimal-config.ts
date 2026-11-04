import { Decimal } from 'decimal.js';

/**
 * Global decimal.js settings per docs/design/16-libs.md ("decimal.js
 * precision and rounding are set globally"):
 *
 * - `precision: 34` — 34 significant digits (the IEEE 754-2008 decimal128
 *   budget). This is the carry width of INTERMEDIATE values (`base = tender ×
 *   tenderFxRate` before the division in `convertSettle`), comfortably above
 *   any money value this system handles (Postgres amounts with currency-scale
 *   results never come close).
 * - `rounding: ROUND_HALF_UP` — every `toDecimalPlaces`/`toSignificantDigits`
 *   call, i.e. the rounding rule of 02-conventions.md. `Money` rounds to its
 *   currency's exponent at construction and after every operation, so no
 *   other rounding mode can leak into a stored amount.
 *
 * This module is a side-effect import in every module of the library, so
 * importing any entry point (index, money, ops) configures the singleton.
 */
Decimal.set({ precision: 34, rounding: Decimal.ROUND_HALF_UP });
