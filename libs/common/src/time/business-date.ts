/**
 * Business date helpers (docs/design/02-conventions.md):
 * a business date is a calendar DATE computed in the time zone
 * `FACTORY_TIMEZONE` and travels as an `YYYY-MM-DD` string.
 */

const ISO_BUSINESS_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * The business date for a given instant, computed in `timeZone` as
 * `YYYY-MM-DD` (en-CA locale formats calendar dates exactly like that).
 */
export function businessDate(
  timeZone: string,
  instant: Date | number = new Date(),
): string {
  return formatBusinessDate(instant, timeZone);
}

/**
 * The `YYYY-MM-DD` business date of `instant` in `timeZone`.
 */
export function formatBusinessDate(
  instant: Date | number,
  timeZone: string,
): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) {
    throw new Error(
      `Cannot compute business date in time zone "${timeZone}": incomplete result`,
    );
  }
  return `${year}-${month}-${day}`;
}

/**
 * Parsed business date. `date` is the UTC midnight instant of that calendar
 * day, which is the canonical instant used for range comparisons
 * (`>= date AND < nextDay`).
 */
export interface ParsedBusinessDate {
  year: number;
  month: number;
  day: number;
  iso: string;
  date: Date;
}

/**
 * Parses an `YYYY-MM-DD` business date. Calendar validity is checked (leap
 * days included); anything invalid throws. Returns the UTC-midnight instant.
 */
export function parseBusinessDate(input: string): ParsedBusinessDate {
  if (!ISO_BUSINESS_DATE.test(input)) {
    throw new Error(
      `Invalid business date "${input}": expected format YYYY-MM-DD`,
    );
  }
  const year = Number(input.slice(0, 4));
  const month = Number(input.slice(5, 7));
  const day = Number(input.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  const isReal =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
  if (!isReal) {
    throw new Error(`Invalid business date "${input}": not a real calendar day`);
  }
  return Object.freeze({ year, month, day, iso: input, date });
}
