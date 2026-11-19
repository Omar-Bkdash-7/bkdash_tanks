import { getMoneyConfiguration } from '@bkdash/money';

/**
 * The deployment's currency pair, or null before money is configured — the
 * only two currencies a sales document may be written in
 * (02-conventions.md "Two-currency model").
 */
export function configuredCurrencies(): {
  base: string;
  secondary: string;
} | null {
  try {
    const configuration = getMoneyConfiguration();
    return {
      base: configuration.baseCurrency,
      secondary: configuration.secondaryCurrency,
    };
  } catch {
    return null;
  }
}
