import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as contracts from '@bkdash/contracts';
import { errorEntry } from '@bkdash/common';

/**
 * The refusal-reason gate (P0.2).
 *
 * A service refusal becomes the HTTP `code` the app branches on, and that code
 * comes straight out of the contract: `reason: z.enum([...])`. Nothing forces
 * those values into the error catalog, so a reason added to a contract and
 * forgotten in the catalog would reach a device as a code the app cannot
 * translate — a silent regression that code review does not catch.
 *
 * This walks the CONTRACT, not a hand-kept list: every exported zod schema in
 * `@bkdash/contracts` is converted to JSON Schema and searched for a `reason`
 * property, so a new refusal reason fails this test by name until it is
 * catalogued. It also scans the literal `throwRefusal('…')` call sites, which
 * are the other way a code reaches a client.
 */

/** Every `reason` value published by the contract, with where it came from. */
function contractReasons(): Map<string, string[]> {
  const found = new Map<string, string[]>();

  const record = (reason: unknown, where: string): void => {
    if (typeof reason !== 'string') return;
    found.set(reason, [...(found.get(reason) ?? []), where]);
  };

  /** Walks a converted schema for an object property named `reason`. */
  const visit = (node: unknown, path: string, depth: number): void => {
    if (depth > 24 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, path, depth + 1);
      return;
    }
    const object = node as Record<string, unknown>;

    const properties = object['properties'];
    if (properties !== null && typeof properties === 'object') {
      const reason = (properties as Record<string, unknown>)['reason'];
      if (reason !== null && typeof reason === 'object') {
        const node = reason as Record<string, unknown>;
        if (Array.isArray(node['enum'])) {
          for (const value of node['enum']) record(value, `${path}.reason`);
        }
        if (typeof node['const'] === 'string') record(node['const'], `${path}.reason`);
      }
    }

    for (const [key, value] of Object.entries(object)) {
      visit(value, key === 'properties' ? path : `${path}.${key}`, depth + 1);
    }
  };

  for (const [exportName, value] of Object.entries(contracts as Record<string, unknown>)) {
    if (!(value instanceof z.ZodType)) continue;
    let json: unknown;
    try {
      json = z.toJSONSchema(value, { io: 'output', target: 'openapi-3.0' });
    } catch {
      // A schema that cannot be converted publishes no HTTP body.
      continue;
    }
    visit(json, exportName, 0);
  }
  return found;
}

/**
 * Reasons the auth RPC uses that the gateway TRANSLATES instead of forwarding
 * (`identity/auth.controller.ts`): `invalid` → `invalid_code` (401),
 * `locked` → `otp_locked` (429), `revoked` → `invalid_token` (401).
 *
 * They are not catalogue codes because they never reach a client as one. This
 * is not a wildcard: every entry is checked twice below — the translated code
 * must be catalogued, and the reason must still be referenced by the auth
 * controller, so a stale exemption fails the test instead of hiding a gap.
 */
const TRANSLATED_AT_THE_EDGE = new Map([
  ['invalid', 'invalid_code'],
  ['locked', 'otp_locked'],
  ['revoked', 'invalid_token'],
]);

const AUTH_CONTROLLER = resolve(process.cwd(), 'apps/gateway/src/identity/auth.controller.ts');

const GATEWAY_SRC = resolve(process.cwd(), 'apps/gateway/src');

/** Every non-spec TypeScript source of the gateway. */
function gatewaySources(dir = GATEWAY_SRC): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'generated') continue;
      files.push(...gatewaySources(path));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      files.push(path);
    }
  }
  return files;
}

/** Literal arguments of `throwRefusal('code')`, with the file that calls it. */
function literalRefusals(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const path of gatewaySources()) {
    for (const match of readFileSync(path, 'utf8').matchAll(/throwRefusal\(\s*'([a-z][a-z0-9_]*)'/g)) {
      const code = match[1];
      if (code === undefined) continue;
      found.set(code, [...(found.get(code) ?? []), path]);
    }
  }
  return found;
}

describe('every refusal reason in the contract is catalogued', () => {
  it('finds the refusal reasons the contract publishes', () => {
    // Guards the walker itself: an empty result would make the gate vacuous.
    const reasons = contractReasons();
    expect(reasons.size).toBeGreaterThan(40);
    expect(reasons.has('insufficient_stock')).toBe(true);
    expect(reasons.has('equipment_not_found')).toBe(true);
  });

  it('catalogues every reason a contract can answer with', () => {
    const missing = [...contractReasons().entries()]
      .filter(([reason]) => !TRANSLATED_AT_THE_EDGE.has(reason))
      .filter(([reason]) => errorEntry(reason) === undefined)
      .map(([reason, where]) => `${reason} (${where[0]})`);
    expect(missing, 'contract reasons missing from the error catalog').toEqual([]);
  });

  it('translates every exempt auth reason to a catalogued code', () => {
    const authSource = readFileSync(AUTH_CONTROLLER, 'utf8');
    const broken: string[] = [];
    for (const [reason, translated] of TRANSLATED_AT_THE_EDGE) {
      if (errorEntry(translated) === undefined) broken.push(`${reason} → ${translated} (uncatalogued)`);
      if (!authSource.includes(`'${reason}'`)) broken.push(`${reason} (no longer translated by the auth controller)`);
    }
    expect(broken, 'stale edge-translation exemption').toEqual([]);
  });

  it('catalogues every literal throwRefusal code', () => {
    const missing = [...literalRefusals().entries()]
      .filter(([code]) => errorEntry(code) === undefined)
      .map(([code, where]) => `${code} (${where[0]})`);
    expect(missing, 'throwRefusal codes missing from the error catalog').toEqual([]);
  });

  it('falls back only to catalogued codes', () => {
    // A `?? 'x'` fallback is allowed when `x` is catalogued (an RPC reply that
    // lost its reason must still answer a code the app knows). `invalid` was
    // uncatalogued, which is why the three production creates no longer use
    // a fallback at all.
    const uncatalogued: string[] = [];
    for (const path of gatewaySources()) {
      const text = readFileSync(path, 'utf8');
      for (const match of text.matchAll(/throwRefusal\(\s*response\.reason \?\? '([a-z_]+)'/g)) {
        const code = match[1];
        if (code !== undefined && errorEntry(code) === undefined) {
          uncatalogued.push(`${code} (${path})`);
        }
      }
    }
    expect(uncatalogued, 'refusal fallbacks missing from the error catalog').toEqual([]);
    expect(errorEntry('invalid')).toBeUndefined();
  });
});
