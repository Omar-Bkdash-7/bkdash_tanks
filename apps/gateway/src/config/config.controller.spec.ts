import { describe, expect, it } from 'vitest';
import type { Response } from 'express';
import { loadConfig } from '@bkdash/common';
import { ConfigController, configEtagOf, ifNoneMatchSatisfied } from './config.controller.js';

/**
 * `GET /v1/config` is the app's first call, made on every cold start and on
 * every resume. It is cacheable by design (P0.4): the body carries an ETag and
 * a matching `If-None-Match` answers 304 with no body. These tests pin the two
 * ways that can go wrong — a 200 that never revalidates (a busy endpoint that
 * should be free) and a 304 that hides a changed value (a stale app).
 */

/** The slice of Express's Response the controller touches. */
class FakeResponse {
  statusCode = 0;
  readonly headers: Record<string, string> = {};
  body: unknown = '__unset__';
  ended = false;

  setHeader(name: string, value: string): this {
    this.headers[name.toLowerCase()] = value;
    return this;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(body: unknown): this {
    this.body = body;
    return this;
  }

  end(): this {
    this.ended = true;
    return this;
  }

  asResponse(): Response {
    return this as unknown as Response;
  }
}

const baseConfig = loadConfig({
  BASE_CURRENCY: 'SYP',
  SECONDARY_CURRENCY: 'USD',
  FACTORY_TIMEZONE: 'Asia/Damascus',
});

/** Calls the route the way Nest would, returning the fake response. */
function call(ifNoneMatch: string | undefined, config = baseConfig, ttl = 900): FakeResponse {
  const res = new FakeResponse();
  new ConfigController(config, ttl, 60).get(ifNoneMatch, res.asResponse());
  return res;
}

describe('GET /v1/config ETag and If-None-Match (P0.4)', () => {
  it('answers 200 with an ETag and a cache directive', () => {
    const res = call(undefined);
    expect(res.statusCode).toBe(200);
    expect(res.headers['etag']).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body).toMatchObject({ apiVersion: 'v1', baseCurrency: 'SYP' });
  });

  it('answers 304 with NO body when the tag matches', () => {
    const first = call(undefined);
    const etag = first.headers['etag'] as string;

    const second = call(etag);
    expect(second.statusCode).toBe(304);
    expect(second.ended).toBe(true);
    // A 304 must not carry a body; the client keeps its cached copy.
    expect(second.body).toBe('__unset__');
    expect(second.headers['etag']).toBe(etag);
  });

  it('treats a weak tag, a list and * as matches', () => {
    const etag = call(undefined).headers['etag'] as string;
    expect(call(`W/${etag}`).statusCode).toBe(304);
    expect(call(`"stale", ${etag}`).statusCode).toBe(304);
    expect(call('*').statusCode).toBe(304);
    expect(call(`"not-the-one"`).statusCode).toBe(200);
    expect(call('').statusCode).toBe(200);
  });

  it('changes the ETag when a configured value changes', () => {
    const other = loadConfig({
      BASE_CURRENCY: 'SYP',
      SECONDARY_CURRENCY: 'USD',
      FACTORY_TIMEZONE: 'Asia/Damascus',
      PAGINATION_DEFAULT_LIMIT: '20',
    });
    const before = call(undefined).headers['etag'] as string;
    const after = call(undefined, other).headers['etag'] as string;
    expect(after).not.toBe(before);
    // ... and the old tag no longer revalidates against the new body.
    expect(call(before, other).statusCode).toBe(200);
  });

  it('derives a strong tag from the body, not from a build number', () => {
    expect(configEtagOf({ a: 1 })).toBe(configEtagOf({ a: 1 }));
    expect(configEtagOf({ a: 1 })).not.toBe(configEtagOf({ a: 2 }));
    expect(configEtagOf({ a: 1 })).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
  });
});

describe('GET /v1/config reads its values from configuration (P0.4)', () => {
  it('publishes the configured money and pagination scales', () => {
    const config = loadConfig({
      BASE_CURRENCY: 'SYP',
      SECONDARY_CURRENCY: 'USD',
      FACTORY_TIMEZONE: 'Asia/Damascus',
      MONEY_AMOUNT_DECIMALS: '0',
      MONEY_PRICE_DECIMALS: '4',
      MONEY_QUANTITY_DECIMALS: '2',
      PAGINATION_DEFAULT_LIMIT: '25',
      PAGINATION_MAX_LIMIT: '100',
    });
    const body = call(undefined, config, 600).body as {
      money: Record<string, number>;
      pagination: Record<string, number>;
      auth: { accessTokenTtlSeconds: number; otpResendIntervalSeconds: number };
      currencies: string[];
      factoryTimezone: string;
    };
    expect(body.money).toEqual({ amountDecimals: 0, priceDecimals: 4, quantityDecimals: 2 });
    expect(body.pagination).toEqual({ defaultLimit: 25, maxLimit: 100 });
    expect(body.auth.accessTokenTtlSeconds).toBe(600);
    expect(body.auth.otpResendIntervalSeconds).toBe(60);
    expect(body.currencies).toEqual(['SYP', 'USD']);
    expect(body.factoryTimezone).toBe('Asia/Damascus');
  });

  it('publishes the order state matrix the guards enforce', () => {
    const body = call(undefined).body as { orderStates: Record<string, unknown> };
    expect(Object.keys(body.orderStates).length).toBeGreaterThan(3);
    expect(body.orderStates['REQUESTED']).toBeDefined();
  });
});

describe('ifNoneMatchSatisfied', () => {
  it('ignores an absent or empty header', () => {
    expect(ifNoneMatchSatisfied(undefined, '"a"')).toBe(false);
    expect(ifNoneMatchSatisfied('   ', '"a"')).toBe(false);
  });

  it('matches ignoring surrounding whitespace', () => {
    expect(ifNoneMatchSatisfied('  "a"  ', '"a"')).toBe(true);
    expect(ifNoneMatchSatisfied('"b", "a"', '"a"')).toBe(true);
  });
});
