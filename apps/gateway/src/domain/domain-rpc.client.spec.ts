import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DomainRpcClient, type DomainRpcTransport } from './domain-rpc.client.js';

/**
 * The gateway→domain client's one shape rule: a list/statement route answers the
 * reply WITHOUT its `ok` discriminator, because that is what the published model
 * says; every other route keeps the reply as it is. No broker — the transport is
 * the injected seam.
 */

const REQUEST = z.object({ limit: z.number() });
const RESPONSE = z.object({ ok: z.literal(true), total: z.number() });

function clientReplying(reply: unknown): DomainRpcClient {
  const transport: DomainRpcTransport = {
    request: async <T>() => reply as T,
  };
  return new DomainRpcClient(transport);
}

const CALL = {
  queue: 'sales.customers.list',
  request: REQUEST,
  payload: { limit: 1 },
  response: RESPONSE,
};

describe('DomainRpcClient', () => {
  it('answers the reply as-is when the route documents the whole envelope', async () => {
    const client = clientReplying({ ok: true, total: 7 });
    await client.onApplicationBootstrap();

    await expect(client.call(CALL)).resolves.toEqual({ ok: true, total: 7 });
  });

  it('drops `ok` for a route whose documented body has no such field', async () => {
    const client = clientReplying({ ok: true, total: 7 });
    await client.onApplicationBootstrap();

    const body = await client.callWithoutOk<{ ok: true; total: number }>(CALL);

    expect(body).toEqual({ total: 7 });
    expect(body).not.toHaveProperty('ok');
  });
});
