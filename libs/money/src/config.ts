import './decimal-config.js';

/**
 * Currency configuration (docs/design/16-libs.md "money"):
 *
 * > Decimals per currency come from configuration for `BASE_CURRENCY` and
 * > `SECONDARY_CURRENCY` (ISO 4217 exponent). An unknown currency throws.
 * > There is no hard-coded currency list and no fallback.
 *
 * The two configured currencies are the WHOLE universe of currencies this
 * deployment knows (02-conventions.md: `CHAR(3)`, allowed values are
 * `BASE_CURRENCY` and `SECONDARY_CURRENCY` only, there is no currency
 * table). Exponents are the ISO 4217 minor-unit exponents (e.g. KWD = 3,
 * USD = 2, JPY = 0) and are configuration too — nothing derives them from
 * the code.
 */

/** One configured currency: ISO code + minor-unit exponent ("decimals"). */
export interface CurrencyDefinition {
  /** Canonical (trimmed, uppercased) ISO 4217 code, e.g. `KWD`. */
  readonly code: string;
  /** Minor-unit exponent the configured deployment treats the code as. */
  readonly decimals: number;
}

export interface CurrencyInput {
  /** 3-letter ISO 4217 code (trim + uppercase normalization applied). */
  code: string;
  /** Minor-unit exponent, an integer in 0..4 (the ISO 4217 range). */
  decimals: number;
}

export interface MoneyConfigurationInput {
  /** The base (reporting/cost/stock) currency of the deployment. */
  base: CurrencyInput;
  /** The secondary (invoice/payment) currency of the deployment. */
  secondary: CurrencyInput;
}

/** The configured currency pair; handed out frozen by configureMoney. */
export interface MoneyConfiguration {
  readonly baseCurrency: string;
  readonly secondaryCurrency: string;
  /** Minor-unit exponent of ANY configured currency; unknown code throws. */
  decimalsOf(code: string): number;
}

let configuration: MoneyConfiguration | null = null;

function defineCurrency(input: CurrencyInput, role: string): CurrencyDefinition {
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new Error(
      `money: ${role} currency must be a 3-letter ISO 4217 code ` +
        `("${input.code}")`,
    );
  }
  if (!Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > 4) {
    throw new Error(
      `money: ${role} currency decimals must be an integer 0..4 ` +
        `(${JSON.stringify(input.decimals)})`,
    );
  }
  return { code, decimals: input.decimals };
}

/**
 * Installs the deployment's currency pair. Reconfiguration overwrites (the
 * last configuration wins) — a service calls this once at boot with the values
 * it validated through `@bkdash/common`'s `AppConfig`; tests configure per
 * suite. Exponents are NOT derived from the code: there is no hard-coded list.
 */
export function configureMoney(input: MoneyConfigurationInput): MoneyConfiguration {
  const base = defineCurrency(input.base, 'base');
  const secondary = defineCurrency(input.secondary, 'secondary');
  if (base.code === secondary.code) {
    throw new Error(
      `money: base and secondary currency must differ ("${base.code}")`,
    );
  }
  const currencies = new Map<string, number>([
    [base.code, base.decimals],
    [secondary.code, secondary.decimals],
  ]);

  configuration = Object.freeze({
    baseCurrency: base.code,
    secondaryCurrency: secondary.code,
    decimalsOf(code: string): number {
      const canonical = normalizeCode(code);
      const decimals = currencies.get(canonical);
      if (decimals === undefined) {
        throw new Error(
          `unknown currency "${canonical}" — configured currencies: ` +
            `${base.code} (${base.decimals} decimals), ${secondary.code} ` +
            `(${secondary.decimals} decimals); there is no fallback`,
        );
      }
      return decimals;
    },
  } satisfies MoneyConfiguration);
  return configuration;
}

/**
 * The active configuration; throws before any Money can exist if `configureMoney`
 * never ran (a service must configure at boot, per the no-fallback rule).
 */
export function getMoneyConfiguration(): MoneyConfiguration {
  if (configuration === null) {
    throw new Error(
      'money: currency configuration missing — call configureMoney(' +
        '{ base, secondary }) before working with Money',
    );
  }
  return configuration;
}

/** Normalizes a reference to the canonical code (trim + uppercase). */
function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * The canonical definition of a configured currency, or a throw:
 * unknown codes NEVER fall back to a default exponent.
 */
export function currencyOf(code: string): CurrencyDefinition {
  const config = getMoneyConfiguration();
  const canonical = normalizeCode(code);
  const decimals = config.decimalsOf(canonical);
  return { code: canonical, decimals };
}
