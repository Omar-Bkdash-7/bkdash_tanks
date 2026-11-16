import { decimalOf } from '@bkdash/money';
import {
  balanceValue,
  movementValue,
  nextBalance,
  parseQuantity,
  parseUnitCost,
  roundCost,
  type BalanceState,
} from './stock-math.js';

/**
 * The weighted-average arithmetic of docs/design/05-inventory.md (M2.3) as
 * pure functions: rules 1 to 3 plus the rounding widths of 02-conventions.md.
 */
describe('stock math (weighted average)', () => {
  const empty: BalanceState = { onHand: decimalOf('0'), avgCost: decimalOf('0') };
  const state = (onHand: string, avgCost: string): BalanceState => ({
    onHand: decimalOf(onHand),
    avgCost: decimalOf(avgCost),
  });

  it('takes the inbound cost as the average when the balance is empty', () => {
    const next = nextBalance(empty, decimalOf('10'), decimalOf('5'));
    expect(next.onHand.toString()).toBe('10');
    expect(next.avgCost.toString()).toBe('5');
  });

  it('takes the inbound cost as the average when the balance is negative', () => {
    const next = nextBalance(state('-4', '9'), decimalOf('2'), decimalOf('3'));
    expect(next.onHand.toString()).toBe('-2');
    expect(next.avgCost.toString()).toBe('3');
  });

  it('blends an inbound into the average (rule 1)', () => {
    // (10 x 5 + 10 x 7) / 20 = 6
    const next = nextBalance(state('10', '5'), decimalOf('10'), decimalOf('7'));
    expect(next.onHand.toString()).toBe('20');
    expect(next.avgCost.toString()).toBe('6');
  });

  it('leaves the average untouched on an outbound (rule 2)', () => {
    const next = nextBalance(state('20', '6'), decimalOf('-5'), decimalOf('999'));
    expect(next.onHand.toString()).toBe('15');
    expect(next.avgCost.toString()).toBe('6');
  });

  it('prices a reversed inbound at its original cost (rule 3)', () => {
    // Original: +10 at 5 blended into +10 at 7 => 20 at 6.
    // Reverse the first: (20 x 6 + -10 x 5) / 10 = 7.
    const next = nextBalance(state('20', '6'), decimalOf('-10'), decimalOf('5'), true);
    expect(next.onHand.toString()).toBe('10');
    expect(next.avgCost.toString()).toBe('7');
  });

  it('keeps the average when a reversed inbound empties the balance', () => {
    const next = nextBalance(state('10', '6'), decimalOf('-10'), decimalOf('5'), true);
    expect(next.onHand.toString()).toBe('0');
    expect(next.avgCost.toString()).toBe('6');
  });

  it('keeps the average when a reversed inbound drives the balance negative', () => {
    const next = nextBalance(state('4', '6'), decimalOf('-10'), decimalOf('5'), true);
    expect(next.onHand.toString()).toBe('-6');
    expect(next.avgCost.toString()).toBe('6');
  });

  it('rounds the average half-up to six places', () => {
    // (1 x 1 + 2 x 2) / 3 = 1.6666666... -> 1.666667
    const next = nextBalance(state('1', '1'), decimalOf('2'), decimalOf('2'));
    expect(next.avgCost.toString()).toBe('1.666667');
    expect(roundCost(decimalOf('1.6666665')).toString()).toBe('1.666667');
  });

  it('rounds the movement value to four places and the balance to three', () => {
    // 3 x 1.234567 = 3.703701, stored at dec(18,4).
    expect(movementValue(decimalOf('3'), decimalOf('1.234567')).toString()).toBe(
      '3.7037',
    );
    const next = nextBalance(
      state('0.001', '0'),
      decimalOf('0.0004'),
      decimalOf('1'),
    );
    expect(next.onHand.toString()).toBe('0.001');
  });

  it('computes the stored value as onHand x average, four places', () => {
    // 3 x 1.234567 = 3.703701 -> dec(18,4).
    expect(balanceValue(state('3', '1.234567')).toString()).toBe('3.7037');
    expect(balanceValue(state('-2.5', '4')).toString()).toBe('-10');
  });

  it('rejects a zero quantity, too many decimals and a non-decimal', () => {
    expect(() => parseQuantity('0')).toThrow(/never be zero/);
    expect(() => parseQuantity('0.0000')).toThrow(/never be zero/);
    expect(() => parseQuantity('1.2345')).toThrow(/fraction digits/);
    expect(() => parseQuantity('abc')).toThrow();
    expect(() => parseQuantity('99999999999999999')).toThrow(/exceeds/);
  });

  it('rejects a negative or over-precise unit cost', () => {
    expect(() => parseUnitCost('-1')).toThrow(/negative/);
    expect(() => parseUnitCost('1.1234567')).toThrow(/fraction digits/);
    expect(parseUnitCost('0').toString()).toBe('0');
  });
});
