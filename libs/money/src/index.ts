// @bkdash/money — Money/Quantity over decimal.js and the document arithmetic
// (docs/design/16-libs.md "money", M0.9.1).

import './decimal-config.js';

export {
  configureMoney,
  currencyOf,
  getMoneyConfiguration,
  type CurrencyDefinition,
  type CurrencyInput,
  type MoneyConfiguration,
  type MoneyConfigurationInput,
} from './config.js';
export { decimalOf, Money, type Decimalish } from './money.js';
export { Quantity } from './quantity.js';
export {
  convertSettle,
  documentTotals,
  lineTotal,
  toBase,
} from './ops.js';
