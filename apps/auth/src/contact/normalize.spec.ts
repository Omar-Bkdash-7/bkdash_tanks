import { describe, expect, it } from 'vitest';
import { normalizeEmail, normalizePhone } from './normalize.js';

const throwsWithMessage = (
  run: () => unknown,
  fragment: string,
): { error: TypeError } => {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TypeError);
  const typed = caught as TypeError;
  expect(typed.message).toContain(fragment);
  return { error: typed };
};

describe('normalizeEmail', () => {
  it('trims and lowercases the address', () => {
    expect(normalizeEmail('  Omar@Bkdash.LOCAL ')).toBe('omar@bkdash.local');
  });

  it('keeps plus-tags and dots as given', () => {
    expect(normalizeEmail('F.Jane.Doe+otp@Example.COM')).toBe(
      'f.jane.doe+otp@example.com',
    );
  });

  it('rejects values that are not even shape-wise an address', () => {
    expect(() => normalizeEmail('')).toThrow(TypeError);
    expect(() => normalizeEmail('   ')).toThrow(TypeError);
    expect(() => normalizeEmail('omar')).toThrow(TypeError);
    expect(() => normalizeEmail('omar@bkdash')).toThrow(TypeError);
    expect(() => normalizeEmail('omar@@bkdash.local')).toThrow(TypeError);
    expect(() => normalizeEmail('omar bkdash@example.com')).toThrow(TypeError);
    // Two observations must behave identically: error messages never echo
    // the input, so nothing has to be replicated out of exceptions later.
    const first = throwsWithMessage(() => normalizeEmail('X'), 'email');
    const second = throwsWithMessage(() => normalizeEmail('other@x'), 'email');
    expect(first.error.message).toBe(second.error.message);
  });
});

describe('normalizePhone', () => {
  it('normalizes formatting noise to E.164', () => {
    expect(normalizePhone(' +44 20 7946 0958 ')).toBe('+442079460958');
    expect(normalizePhone('+9647700000001')).toBe('+9647700000001');
  });

  it('requires an explicit default country for national writing', () => {
    const error = throwsWithMessage(() => normalizePhone('020 7946 0958'), '+');
    expect(error.error.message).toContain('default country');
  });

  it('applies an explicit default country to national input', () => {
    expect(normalizePhone('020 7946 0958', { defaultCountry: 'GB' })).toBe(
      '+442079460958',
    );
    expect(normalizePhone('07700000001', { defaultCountry: 'IQ' })).toBe(
      '+9647700000001',
    );
  });

  it('rejects a wrong default country', () => {
    expect(() =>
      normalizePhone('020 7946 0958', { defaultCountry: 'US' }),
    ).toThrow(TypeError);
  });

  it('rejects invalid and empty input without echoing it', () => {
    expect(() => normalizePhone('')).toThrow(TypeError);
    // No "+" and no country hint: the explicit-input rule fires first.
    expect(() => normalizePhone('zz')).toThrow('start with +');
    expect(() => normalizePhone('1234')).toThrow('start with +');
    // Starts with "+" but is not a number at all: E.164 verdict.
    expect(() => normalizePhone('+441632')).toThrow('E.164');
    const first = throwsWithMessage(() => normalizePhone('+1'), 'E.164');
    const second = throwsWithMessage(
      () => normalizePhone('+999abc'),
      'E.164',
    );
    expect(first.error.message).toBe(second.error.message);
  });
});
