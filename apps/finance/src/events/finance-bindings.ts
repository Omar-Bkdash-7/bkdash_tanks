/**
 * The ledger's topology: one queue per producer (12-events.md), and the routing
 * keys finance books money from. They sit beside the consumer that handles
 * them so a new money event and its binding stay one edit.
 *
 * `#` and not `*`: an AMQP topic's `*` is exactly one word, and every event
 * type is versioned — `sales.payment.received.v1` is four words, so a
 * three-word `sales.payment.*` matched nothing. The broker answered NO_ROUTE,
 * the outbox kept the row with its error, and the ledger never saw a customer
 * payment or an advance. `finance-bindings.spec.ts` walks the types the
 * consumer handles through this list, so a versioned suffix cannot silently
 * fall outside its queue again.
 */
export const FINANCE_LEDGER_BINDINGS = [
  {
    consumer: 'finance',
    producer: 'sales',
    patterns: [
      'sales.payment.#',
      'sales.invoice.confirmed.v1',
      'sales.invoice.cancelled.v1',
      'sales.return.confirmed.v1',
    ],
  },
  {
    consumer: 'finance',
    producer: 'procurement',
    patterns: [
      'procurement.supplier-payment.#',
      'procurement.purchase-invoice.confirmed.v1',
      'procurement.purchase-invoice.cancelled.v1',
    ],
  },
  {
    consumer: 'finance',
    producer: 'hr',
    patterns: ['hr.advance.#', 'hr.wage.paid.#'],
  },
  {
    consumer: 'finance',
    producer: 'production',
    patterns: ['production.run.#', 'production.fuel-usage.voided.v1'],
  },
  {
    consumer: 'finance',
    producer: 'inventory',
    // M5.9.1: the cost inventory put on a run's outputs and on a fuel log.
    patterns: ['inventory.movements-applied.v1'],
  },
];
