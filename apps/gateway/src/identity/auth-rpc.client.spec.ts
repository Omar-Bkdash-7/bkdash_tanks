import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common';
import { runWithCorrelationId } from '@bkdash/common';
import { AUTH_REGISTER_RPC, AUTH_OTP_VERIFY_RPC } from '@bkdash/contracts';
import { describe, expect, it, vi } from 'vitest';
import { AuthRpcClient, type AuthRpcTransport } from './auth-rpc.client.js';

/**
 * The gateway→auth adapter's boundary behavior (docs/tasks/m1.md M1.9): the
 * outgoing message is validated against its contract schema before it can
 * reach the broker, the reply is validated before any route sees it, and the
 * two transport failures land on distinct statuses (503 = not wired, 502 =
 * the dependency failed). No broker: the transport is the injected seam.
 */

const MESSAGE = {
  email: 'new.customer@example.com',
  phone: '+9647701112223',
  fullName: 'New Customer',
};

interface Call {
  exchange: string;
  routingKey: string;
  payload: unknown;
  options?: { correlationId?: string; timeoutMs?: number };
}

function transportReturning(reply: unknown): {
  transport: AuthRpcTransport;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    transport: {
      request: vi.fn(async (exchange, routingKey, payload, options) => {
        calls.push({ exchange, routingKey, payload, options });
        return reply;
      }),
    } as unknown as AuthRpcTransport,
  };
}

describe('AuthRpcClient', () => {
  it('answers 503 before any transport exists (brokerless boot)', async () => {
    const client = new AuthRpcClient(undefined, undefined);
    await client.onApplicationBootstrap();

    await expect(client.register(MESSAGE)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('sends the contract message on the contract queue and returns the parsed reply', async () => {
    const { transport, calls } = transportReturning({
      ok: true,
      userId: '018f0000-0000-7cc2-9d3e-000000000001',
    });
    const client = new AuthRpcClient(transport);
    await client.onApplicationBootstrap();

    const result = await client.register(MESSAGE);
    expect(result).toEqual({
      ok: true,
      userId: '018f0000-0000-7cc2-9d3e-000000000001',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      exchange: '',
      routingKey: AUTH_REGISTER_RPC,
      payload: MESSAGE,
    });
  });

  it("carries the HTTP request's correlation id onto the RPC", async () => {
    const { transport, calls } = transportReturning({ ok: true });
    const client = new AuthRpcClient(transport);
    await client.onApplicationBootstrap();

    await runWithCorrelationId('corr-123', () =>
      client.requestOtp({ email: 'someone@example.com' }),
    );
    expect(calls[0]?.options).toEqual({
      correlationId: 'corr-123',
      timeoutMs: 10_000,
    });
  });

  it('refuses to publish a message that violates its contract', async () => {
    const { transport, calls } = transportReturning({ ok: false, reason: 'invalid' });
    const client = new AuthRpcClient(transport);
    await client.onApplicationBootstrap();

    await expect(
      client.verifyOtp({ email: 'someone@example.com', code: 'not-digits' }),
    ).rejects.toThrowError(/must be 4-10 digits/);
    expect(calls).toHaveLength(0);
    expect(AUTH_OTP_VERIFY_RPC).toBe('auth.otp.verify');
  });

  it('answers 502 for a transport failure (timeout, broker error, auth throw)', async () => {
    const client = new AuthRpcClient({
      request: vi.fn(async () => {
        throw new Error('RPC request timeout after 10000ms');
      }),
    } as unknown as AuthRpcTransport);
    await client.onApplicationBootstrap();

    const failure = client.register(MESSAGE);
    await expect(failure).rejects.toBeInstanceOf(BadGatewayException);
    await expect(failure).rejects.toThrow('Identity request failed');
  });

  it('answers 502 for a reply that is not what the contract mints', async () => {
    // An extra field is a violation, not noise — the reply schemas are strict.
    const { transport } = transportReturning({
      ok: true,
      userId: '018f0000-0000-7cc2-9d3e-000000000001',
      role: 'ADMIN',
    });
    const client = new AuthRpcClient(transport);
    await client.onApplicationBootstrap();

    await expect(client.register(MESSAGE)).rejects.toThrow(
      'Identity response contract violation',
    );
  });
});
