import { Money, Quantity, decimalOf, documentTotals } from '@bkdash/money';

/**
 * The order arithmetic of docs/design/08-sales.md and 02-conventions.md:
 *
 * - `lineTotal = quantity × unitPrice − discountAmount`, rounded half-up to
 *   the document currency's decimals (16-libs.md: each line is rounded once).
 *   The multiplication happens at full precision — `unitPrice` is dec(18,6)
 *   while a whole-unit currency has no minor unit, so rounding the price
 *   first (what `lineTotal(quantity, new Money(price, currency))` would do)
 *   would turn 2 × 1500.5 SYP into 3002 instead of 3001.
 * - `subtotal` = sum of the already-rounded line totals.
 * - `total = subtotal − discountAmount + deliveryFee + taxAmount`.
 *
 * A discount can never exceed the line it discounts, and the document can
 * never end up negative: both return `null` and the caller refuses the order
 * with `invalid_line` instead of storing a nonsensical total.
 *
 * Quantities and amounts arrive as strings (the contract's decimal wire
 * format) and come back as strings too — the database and the wire both keep
 * the decimal as text.
 */
export interface OrderTotalsLineInput {
  quantity: string;
  unitPrice: string;
  discountAmount?: string;
}

export interface OrderTotalsInput {
  currency: string;
  lines: readonly OrderTotalsLineInput[];
  discountAmount?: string;
  deliveryFee?: string;
  taxAmount?: string;
}

export interface OrderTotals {
  lineTotals: string[];
  subtotal: string;
  total: string;
}

export function computeOrderTotals(input: OrderTotalsInput): OrderTotals | null {
  const lineAmounts: Money[] = [];
  for (const line of input.lines) {
    const gross = new Money(
      new Quantity(line.quantity).value.times(decimalOf(line.unitPrice)),
      input.currency,
    );
    const net = gross.subtract(
      new Money(line.discountAmount ?? '0', input.currency),
    );
    if (net.amount.lt(0)) {
      return null; // a line discount larger than the line itself
    }
    lineAmounts.push(net);
  }

  const subtotal = documentTotals(input.currency, lineAmounts);
  const total = documentTotals(
    input.currency,
    lineAmounts,
    input.discountAmount ?? '0',
    input.deliveryFee ?? '0',
    input.taxAmount ?? '0',
  );
  if (total.amount.lt(0)) {
    return null; // the document discount swallows the whole order
  }

  return {
    lineTotals: lineAmounts.map((amount) => amount.toString()),
    subtotal: subtotal.toString(),
    total: total.toString(),
  };
}
