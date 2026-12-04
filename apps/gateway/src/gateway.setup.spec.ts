import { afterEach, describe, expect, it } from 'vitest';
import { applyContractConventions } from './gateway.setup.js';
import type { OpenAPIObject } from '@nestjs/swagger';

/**
 * `servers` is deployment metadata from configuration (P0.1), not whichever
 * host happened to run the generator. These tests pin the three forms of that
 * configuration, because a contract that silently names a laptop in production
 * is a client bug that only shows up on a device.
 */

/** A minimal document: `applyContractConventions` only needs `paths`. */
function document(): OpenAPIObject {
  return {
    openapi: '3.0.0',
    info: { title: 'test', version: '1.0.0' },
    paths: { '/v1/orders': { get: { responses: { '200': { description: 'ok' } } } } },
  } as unknown as OpenAPIObject;
}

function serversWith(env: { urls?: string; url?: string }) {
  delete process.env['GATEWAY_PUBLIC_URLS'];
  delete process.env['GATEWAY_PUBLIC_URL'];
  if (env.urls !== undefined) process.env['GATEWAY_PUBLIC_URLS'] = env.urls;
  if (env.url !== undefined) process.env['GATEWAY_PUBLIC_URL'] = env.url;

  const doc = document();
  applyContractConventions(doc);
  return doc.servers ?? [];
}

afterEach(() => {
  delete process.env['GATEWAY_PUBLIC_URLS'];
  delete process.env['GATEWAY_PUBLIC_URL'];
});

describe('applyContractConventions servers', () => {
  it('lists every configured environment, in order', () => {
    const servers = serversWith({
      urls: 'https://api.example.org|Production, https://staging.api.example.org|Staging',
    });
    expect(servers.map((server) => server.url)).toEqual([
      'https://api.example.org',
      'https://staging.api.example.org',
    ]);
    expect(servers.map((server) => server.description)).toEqual(['Production', 'Staging']);
  });

  it('keeps the whole description when it contains a pipe', () => {
    const servers = serversWith({ urls: 'https://api.example.org|Primary | EU' });
    expect(servers[0]?.description).toBe('Primary|EU');
  });

  it('strips a trailing slash from every origin', () => {
    const servers = serversWith({ urls: 'https://api.example.org/' });
    expect(servers[0]?.url).toBe('https://api.example.org');
  });

  it('supports the single-origin form', () => {
    const servers = serversWith({ url: 'https://api.example.org' });
    expect(servers).toHaveLength(1);
    expect(servers[0]?.url).toBe('https://api.example.org');
  });

  it('falls back to the local origin and says so', () => {
    const servers = serversWith({});
    expect(servers).toHaveLength(1);
    expect(servers[0]?.url).toBe('http://localhost:3000');
    expect(servers[0]?.description).toMatch(/local development/);
  });

  it('ignores an empty configured list', () => {
    const servers = serversWith({ urls: ' , ' });
    expect(servers[0]?.url).toBe('http://localhost:3000');
  });
});
