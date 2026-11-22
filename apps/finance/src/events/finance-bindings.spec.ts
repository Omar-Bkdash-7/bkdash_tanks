import { describe, expect, it } from 'vitest';
import {
  HR_ADVANCE_PAID_EVENT,
  HR_ADVANCE_VOIDED_EVENT,
  HR_WAGE_PAID_EVENT,
  INVENTORY_MOVEMENTS_APPLIED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
  PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
  PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  PRODUCTION_RUN_COMPLETED_EVENT,
  PRODUCTION_RUN_REVERSED_EVENT,
  SALES_INVOICE_CANCELLED_EVENT,
  SALES_INVOICE_CONFIRMED_EVENT,
  SALES_PAYMENT_RECEIVED_EVENT,
  SALES_PAYMENT_VOIDED_EVENT,
  SALES_RETURN_CONFIRMED_EVENT,
} from '@bkdash/contracts';
import { FINANCE_LEDGER_BINDINGS } from './finance-bindings.js';

/**
 * AMQP topic matching: `*` is exactly one word, `#` is zero or more. This is
 * the broker's rule, not an approximation of it — the M5.10 walk failed because
 * `sales.payment.*` was read as if `*` were a suffix wildcard.
 */
function routes(pattern: string, routingKey: string): boolean {
  const parts = pattern.split('.');
  const words = routingKey.split('.');

  const walk = (at: number, word: number): boolean => {
    if (at === parts.length) return word === words.length;
    if (parts[at] === '#') {
      for (let next = word; next <= words.length; next += 1) {
        if (walk(at + 1, next)) return true;
      }
      return false;
    }
    if (word === words.length) return false;
    if (parts[at] !== '*' && parts[at] !== words[word]) return false;
    return walk(at + 1, word + 1);
  };

  return walk(0, 0);
}

/** Every event type the ledger books, by the producer that publishes it. */
const HANDLED: Record<string, string[]> = {
  sales: [
    SALES_PAYMENT_RECEIVED_EVENT,
    SALES_PAYMENT_VOIDED_EVENT,
    SALES_INVOICE_CONFIRMED_EVENT,
    SALES_INVOICE_CANCELLED_EVENT,
    SALES_RETURN_CONFIRMED_EVENT,
  ],
  procurement: [
    PROCUREMENT_PURCHASE_INVOICE_CONFIRMED_EVENT,
    PROCUREMENT_PURCHASE_INVOICE_CANCELLED_EVENT,
    PROCUREMENT_SUPPLIER_PAYMENT_RECORDED_EVENT,
    PROCUREMENT_SUPPLIER_PAYMENT_VOIDED_EVENT,
  ],
  hr: [HR_ADVANCE_PAID_EVENT, HR_ADVANCE_VOIDED_EVENT, HR_WAGE_PAID_EVENT],
  production: [
    PRODUCTION_RUN_COMPLETED_EVENT,
    PRODUCTION_RUN_REVERSED_EVENT,
    PRODUCTION_FUEL_USAGE_VOIDED_EVENT,
  ],
  inventory: [INVENTORY_MOVEMENTS_APPLIED_EVENT],
};

describe('finance ledger bindings', () => {
  it('gives every producer its own queue under the finance consumer', () => {
    expect(FINANCE_LEDGER_BINDINGS.map((binding) => binding.producer)).toEqual([
      'sales',
      'procurement',
      'hr',
      'production',
      'inventory',
    ]);
    for (const binding of FINANCE_LEDGER_BINDINGS) {
      expect(binding.consumer).toBe('finance');
      expect(binding.patterns.length).toBeGreaterThan(0);
    }
  });

  it('routes every event type the consumer books to its producer', () => {
    const missing: string[] = [];
    for (const [producer, types] of Object.entries(HANDLED)) {
      const binding = FINANCE_LEDGER_BINDINGS.find(
        (candidate) => candidate.producer === producer,
      );
      if (binding === undefined) {
        missing.push(`${producer}: no binding`);
        continue;
      }
      for (const type of types) {
        const routed = binding.patterns.some((pattern) =>
          routes(pattern, type),
        );
        if (!routed) missing.push(`${producer}: ${type}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('does not route another producer\'s event into a queue', () => {
    for (const producer of Object.keys(HANDLED)) {
      const binding = FINANCE_LEDGER_BINDINGS.find(
        (candidate) => candidate.producer === producer,
      );
      if (binding === undefined) continue;
      for (const [otherProducer, otherTypes] of Object.entries(HANDLED)) {
        if (otherProducer === producer) continue;
        for (const type of otherTypes) {
          const routed = binding.patterns.some((pattern) =>
            routes(pattern, type),
          );
          expect(routed, `${producer} must not carry ${type}`).toBe(false);
        }
      }
    }
  });
});
