import { describe, expect, it } from 'vitest';
import {
  IDEMPOTENCY_KEY_MAX,
  IDEMPOTENCY_SCOPE_MAX,
  canonicalJson,
  idempotencyScope,
  requestHash,
} from './hash.js';

describe('canonicalJson', () => {
  it('sorts object keys recursively (stable key order)', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(
      canonicalJson({ z: { y: { x: 1, w: [{ b: 2, a: 1 }] } }, a: 0 }),
    ).toBe('{"a":0,"z":{"y":{"w":[{"a":1,"b":2}],"x":1}}}');
    // same members, different orderings — identical canonical form
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it('keeps array order (arrays are positional, not keyed)', () => {
    expect(canonicalJson([{ a: 1 }, { b: 2 }])).toBe('[{"a":1},{"b":2}]');
    expect(canonicalJson([{ b: 2 }, { a: 1 }])).toBe('[{"b":2},{"a":1}]');
  });

  it('passes scalars through JSON semantics', () => {
    expect(canonicalJson('str')).toBe('"str"');
    expect(canonicalJson(12)).toBe('12');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(1.5)).toBe('1.5');
  });
});

describe('requestHash', () => {
  it('is the sha256 hex of canonical { method, path, body }', () => {
    const hash = requestHash('POST', '/things', { a: 1 });
    expect(hash).toMatch(/^[0-9a-f]{64}$/); // CHAR(64) column
  });

  it('is stable across key order and equals method case', () => {
    expect(requestHash('POST', '/t', { a: 1, b: 2 })).toBe(
      requestHash('POST', '/t', { b: 2, a: 1 }),
    );
    expect(requestHash('post', '/t', null)).toBe(
      requestHash('POST', '/t', null),
    );
  });

  it('separates different methods, paths and bodies', () => {
    const base = requestHash('POST', '/t', { a: 1 });
    expect(requestHash('GET', '/t', { a: 1 })).not.toBe(base);
    expect(requestHash('POST', '/t/other', { a: 1 })).not.toBe(base);
    expect(requestHash('POST', '/t', { a: 2 })).not.toBe(base);
    // missing body canonicalizes to null
    expect(requestHash('POST', '/t', undefined)).toBe(
      requestHash('POST', '/t', null),
    );
  });
});

describe('idempotencyScope', () => {
  it('joins the user with the route path', () => {
    expect(idempotencyScope('user-1', '/things')).toBe('user-1:/things');
    expect(idempotencyScope('user-1', '/things/9/lines')).toBe(
      'user-1:/things/9/lines',
    );
  });

  it('never exceeds the VARCHAR(150) column', () => {
    const longRoute = `/${'x'.repeat(400)}`;
    const scope = idempotencyScope('user-1', longRoute);
    expect(scope.length).toBeLessThanOrEqual(IDEMPOTENCY_SCOPE_MAX);
    expect(scope.startsWith('user-1:')).toBe(true);
  });
});

describe('column limits', () => {
  it('matches 03-common-tables.md', () => {
    expect(IDEMPOTENCY_KEY_MAX).toBe(100);
    expect(IDEMPOTENCY_SCOPE_MAX).toBe(150);
  });
});
