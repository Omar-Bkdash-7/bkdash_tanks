import { describe, expect, it } from 'vitest';
import type { Response } from 'express';
import type { AppConfig } from '@bkdash/common';
import { ConfigController } from './config.controller.js';

/** The response object the controller touches: two headers and a status. */
function fakeResponse() {
  const headers: Record<string, string> = {};
  let status = 200;
  const response = {
    setHeader(name: string, value: string): void {
      headers[name] = value;
    },
    status(next: number): unknown {
      status = next;
      return response;
    },
  };
  return {
    response: response as unknown as Response,
    headers,
    statusOf: (): number => status,
  };
}

const CONFIG = {
  baseCurrency: 'USD',
  secondaryCurrency: 'SYP',
  factoryTimezone: 'Asia/Damascus',
} as AppConfig;

function controller(otpResendIntervalSeconds = 60): ConfigController {
  return new ConfigController(CONFIG, 900, otpResendIntervalSeconds);
}

describe('ConfigController (GET /v1/config)', () => {
  it('answers the deployment facts a client cannot hardcode', () => {
    const { response } = fakeResponse();
    const body = controller().get(undefined, response);

    expect(body).toMatchObject({
      apiVersion: 'v1',
      baseCurrency: 'USD',
      secondaryCurrency: 'SYP',
      currencies: ['USD', 'SYP'],
      factoryTimezone: 'Asia/Damascus',
      auth: { accessTokenTtlSeconds: 900, otpResendIntervalSeconds: 60 },
    });
  });

  it('carries an ETag and is revalidatable, never cached without checking', () => {
    const { response, headers } = fakeResponse();
    controller().get(undefined, response);

    expect(headers['ETag']).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect(headers['Cache-Control']).toBe('public, max-age=0, must-revalidate');
  });

  it('a matching If-None-Match answers 304 with no body', () => {
    const first = fakeResponse();
    controller().get(undefined, first.response);
    const etag = first.headers['ETag']!;

    const second = fakeResponse();
    const body = controller().get(etag, second.response);

    expect(body).toBeUndefined();
    expect(second.statusOf()).toBe(304);
    expect(second.headers['ETag']).toBe(etag);
  });

  it('an older ETag still gets the body', () => {
    const { response } = fakeResponse();
    const body = controller().get('"stale"', response);

    expect(body).toBeDefined();
    expect(body?.contractVersion).toBeDefined();
  });

  it('a deployment with another resend interval has another ETag', () => {
    const sixty = fakeResponse();
    controller(60).get(undefined, sixty.response);
    const ninety = fakeResponse();
    controller(90).get(undefined, ninety.response);

    expect(ninety.headers['ETag']).not.toBe(sixty.headers['ETag']);
  });
});
