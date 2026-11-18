import { describe, expect, it } from 'vitest';
import {
  businessDate,
  formatBusinessDate,
  parseBusinessDate,
} from './business-date.js';

describe('businessDate / formatBusinessDate (across time zones)', () => {
  const instant = Date.UTC(2026, 0, 15, 23, 30, 0); // 2026-01-15T23:30:00Z

  it('returns the date of the instant in UTC', () => {
    expect(businessDate('UTC', instant)).toBe('2026-01-15');
  });

  it('rolls to the next calendar day east of UTC', () => {
    // 23:30Z + 03:00 → 2026-01-16T02:30 local
    expect(businessDate('Asia/Damascus', instant)).toBe('2026-01-16');
  });

  it('rolls to the previous calendar day west of UTC', () => {
    // 23:30Z - 10:00 → 2026-01-15T13:30 local... use a wider example instead
    const lateWest = Date.UTC(2026, 0, 1, 2, 0, 0); // 2026-01-01T02:00Z
    expect(businessDate('Pacific/Honolulu', lateWest)).toBe('2025-12-31');
  });

  it('handles the US DST switch on the same UTC instant set', () => {
    // 2nd Sunday of March 2026 is Mar 8: clocks jump EST (-5) → EDT (-4)
    // at 07:00Z. 06:59Z is still 01:59 EST on Mar 8; 04:59Z is Mar 7 23:59.
    expect(businessDate('America/New_York', Date.UTC(2026, 2, 8, 6, 59))).toBe(
      '2026-03-08',
    );
    expect(businessDate('America/New_York', Date.UTC(2026, 2, 8, 4, 59))).toBe(
      '2026-03-07',
    );
  });

  it('handles the southern-hemisphere DST zone (Pacific/Auckland)', () => {
    // June is NZ winter: NZST (+12). 12:30Z → 00:30 Jun 16 local.
    expect(businessDate('Pacific/Auckland', Date.UTC(2026, 5, 15, 12, 30))).toBe(
      '2026-06-16',
    );
    expect(businessDate('Pacific/Auckland', Date.UTC(2026, 5, 15, 11, 0))).toBe(
      '2026-06-15',
    );
  });

  it('accepts Date objects and numeric instants', () => {
    expect(formatBusinessDate(new Date(instant), 'UTC')).toBe('2026-01-15');
    expect(formatBusinessDate(instant, 'UTC')).toBe('2026-01-15');
  });

  it('pads single-digit months and days', () => {
    const jan2 = Date.UTC(2026, 0, 2, 0, 5, 0);
    expect(businessDate('UTC', jan2)).toBe('2026-01-02');
  });

  it('throws for an unknown time zone', () => {
    expect(() => businessDate('Factory/Nowhere', instant)).toThrow();
  });
});

describe('parseBusinessDate', () => {
  it('parses a valid date into its parts and a UTC-midnight instant', () => {
    const parsed = parseBusinessDate('2026-01-02');
    expect(parsed.year).toBe(2026);
    expect(parsed.month).toBe(1);
    expect(parsed.day).toBe(2);
    expect(parsed.iso).toBe('2026-01-02');
    expect(parsed.date.getTime()).toBe(Date.UTC(2026, 0, 2));
  });

  it('accepts real leap days', () => {
    expect(parseBusinessDate('2024-02-29').iso).toBe('2024-02-29');
    expect(parseBusinessDate('2000-02-29').iso).toBe('2000-02-29');
  });

  it('rejects impossible dates', () => {
    expect(() => parseBusinessDate('2026-02-29')).toThrow(/not a real calendar day/);
    expect(() => parseBusinessDate('2026-02-30')).toThrow(/not a real calendar day/);
    expect(() => parseBusinessDate('2026-04-31')).toThrow();
    expect(() => parseBusinessDate('2026-13-01')).toThrow(/YYYY-MM-DD/);
    expect(() => parseBusinessDate('2026-00-10')).toThrow();
    expect(() => parseBusinessDate('2026/01/02')).toThrow(/YYYY-MM-DD/);
    expect(() => parseBusinessDate('2026-1-2')).toThrow(/YYYY-MM-DD/);
    expect(() => parseBusinessDate('')).toThrow();
    expect(() => parseBusinessDate('hello')).toThrow();
  });

  it('round-trips format → parse', () => {
    const iso = businessDate('Asia/Damascus', Date.UTC(2026, 5, 30, 23, 0));
    expect(parseBusinessDate(iso).iso).toBe(iso);
  });
});
