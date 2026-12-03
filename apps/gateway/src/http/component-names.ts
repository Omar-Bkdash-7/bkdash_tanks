/**
 * The name a `@bkdash/contracts` export takes in `components.schemas` (P0.1).
 *
 * The contract's exports are already the domain's names
 * (`orderSnapshotSchema`, `financeExchangeRateSetMessageSchema`), so the
 * component is that name without the `Schema` suffix, capitalised:
 * `OrderSnapshot`, `FinanceExchangeRateSetMessage`. A generated Dart client
 * then gets one class named after the domain concept, not one anonymous class
 * per endpoint.
 */
export function componentNameOf(exportName: string): string {
  const base = exportName.replace(/Schema$/, '').replace(/^[a-z]/, (first) =>
    first.toUpperCase(),
  );
  return base;
}
