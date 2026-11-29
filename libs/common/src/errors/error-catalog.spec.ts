import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ERROR_CATALOG } from './error-catalog.js';

/**
 * The catalog's own gate (docs/tasks/m7.md M7.6 / P0.2).
 *
 * The catalog is the table the gateway maps refusals through and the app
 * translates with, so two things must stay true and are otherwise invisible in
 * code review:
 *
 * 1. every entry is usable — a real HTTP status, an English message on the
 *    wire, and a reference Arabic translation;
 * 2. the published table in `docs/api/openapi.md` is EXACTLY this catalog:
 *    no code documented but unhandled, none handled but undocumented, and no
 *    status that disagrees with the doc.
 *
 * The second half is why this spec reads the doc: the doc is what the Flutter
 * team reads, and a drift here is a client bug, not a documentation nit.
 */

const DOC_PATH = resolve(process.cwd(), 'docs/api/openapi.md');

/** `| `code` | 400 | English | Arabic | notes |` rows of the catalog table. */
function documentedCodes(): Map<string, number> {
  const markdown = readFileSync(DOC_PATH, 'utf8');
  const found = new Map<string, number>();
  for (const line of markdown.split('\n')) {
    const match = /^\|\s*`([a-z][a-z0-9_]*)`\s*\|\s*(\d{3})\s*\|/.exec(line);
    if (match === null) continue;
    const [, code, status] = match;
    if (code === undefined || status === undefined) continue;
    found.set(code, Number(status));
  }
  return found;
}

const catalogued = Object.entries(ERROR_CATALOG);

describe('the error catalog', () => {
  it('gives every code a real status and both messages', () => {
    for (const [code, entry] of catalogued) {
      expect(entry.status, `${code} status`).toBeGreaterThanOrEqual(400);
      expect(entry.status, `${code} status`).toBeLessThanOrEqual(599);
      expect(entry.en.trim(), `${code} English message`).not.toBe('');
      expect(entry.ar.trim(), `${code} Arabic message`).not.toBe('');
    }
  });

  it('is exactly the table published in docs/api/openapi.md', () => {
    const documented = documentedCodes();

    const undocumented = catalogued
      .map(([code, entry]) => [code, entry.status] as const)
      .filter(([code]) => !documented.has(code))
      .map(([code]) => code);
    const unhandled = [...documented.keys()].filter(
      (code) => ERROR_CATALOG[code as keyof typeof ERROR_CATALOG] === undefined,
    );
    const statusMismatch = catalogued
      .filter(([code, entry]) => documented.get(code) !== undefined && documented.get(code) !== entry.status)
      .map(([code, entry]) => `${code}: catalog ${entry.status}, doc ${String(documented.get(code))}`);

    expect(undocumented, 'catalogued but missing from the doc table').toEqual([]);
    expect(unhandled, 'documented but absent from the catalog').toEqual([]);
    expect(statusMismatch, 'status differs between catalog and doc').toEqual([]);
  });
});
