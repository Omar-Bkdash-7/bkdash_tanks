import { configureMoney } from '@bkdash/money';

/**
 * Installs the deployment's currency pair for `libs/money`
 * (docs/design/16-libs.md "money"): `BASE_CURRENCY` and `SECONDARY_CURRENCY`
 * come from the validated environment, and their minor-unit exponents are the
 * ISO 4217 ones as published by ICU (`Intl.NumberFormat`) — an unknown code
 * throws, there is no fallback and no hard-coded currency table.
 *
 * `Intl` is asked for the currency's own fraction digits, so SYP resolves to 0
 * (CLDR prices the pound in whole units), USD to 2 and JPY to 0 without this
 * service ever listing currencies.
 */
export function isoCurrencyDecimals(code: string): number {
  const resolved = new Intl.NumberFormat('en', {
    style: 'currency',
    currency: code,
  }).resolvedOptions();
  const decimals = resolved.maximumFractionDigits;
  if (decimals === undefined) {
    throw new Error(`money: no ISO 4217 exponent for "${code}"`);
  }
  return decimals;
}

/** Configures `@bkdash/money` for this process from the validated env. */
export function configureProcurementMoney(config: {
  baseCurrency: string;
  secondaryCurrency: string;
}): void {
  configureMoney({
    base: {
      code: config.baseCurrency,
      decimals: isoCurrencyDecimals(config.baseCurrency),
    },
    secondary: {
      code: config.secondaryCurrency,
      decimals: isoCurrencyDecimals(config.secondaryCurrency),
    },
  });
}
