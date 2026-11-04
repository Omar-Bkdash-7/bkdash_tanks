import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import { RpcClient } from './rpc-client.js';

function createMockChannel(): Channel {
  return {
    consume: vi
      .fn()
      .mockResolvedValue({ consumerTag: 'test-consumer-tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn(),
  } as unknown as Channel;
}

function createMockReply(
  correlationId: string,
  content: Record<string, unknown>,
): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(content), 'utf8'),
    properties: { correlationId },
    fields: {},
  } as ConsumeMessage;
}

describe('RpcClient', () => {
  let channel: Channel;
  let client: RpcClient;
  let consumeCallback: (message: ConsumeMessage | null) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    channel = createMockChannel();
    client = new RpcClient(channel, 5000);

    // Capture the consume callback
    vi.mocked(channel.consume).mockImplementation(
      async (_queue, callback, _options) => {
        consumeCallback = callback as (message: ConsumeMessage | null) => void;
        return { consumerTag: 'test-consumer-tag' } as never;
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('start', () => {
    it('starts consuming from Direct Reply-To queue', async () => {
      await client.start();

      expect(channel.consume).toHaveBeenCalledWith(
        'amq.rabbitmq.reply-to',
        expect.any(Function),
        { noAck: true },
      );
    });
  });

  describe('stop', () => {
    it('cancels the reply consumer', async () => {
      await client.start();
      await client.stop();

      expect(channel.cancel).toHaveBeenCalledWith('test-consumer-tag');
    });
  });

  describe('request', () => {
    beforeEach(async () => {
      await client.start();
    });

    it('resolves when reply arrives with matching correlationId', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-123' },
      );

      expect(channel.publish).toHaveBeenCalledWith(
        'test.exchange',
        'test.routing.key',
        Buffer.from(JSON.stringify({ data: 'request' }), 'utf8'),
        {
          replyTo: 'amq.rabbitmq.reply-to',
          correlationId: 'corr-123',
          contentType: 'application/json',
          persistent: false,
        },
      );

      const reply = createMockReply('corr-123', {
        result: { data: 'response' },
      });
      consumeCallback(reply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toEqual({ data: 'response' });
    });

    it('rejects after timeout and cleans up pending map', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-timeout', timeoutMs: 500 },
      );
      // Attach the rejection expectation synchronously: the timer fires during
      // advanceTimersByTimeAsync below, before any later await would.
      const assertion = expect(requestPromise).rejects.toThrow(
        'RPC request timeout after 500ms (correlationId: corr-timeout)',
      );

      await vi.advanceTimersByTimeAsync(500);

      await assertion;

      // Verify pending map is cleaned up (late reply should be ignored)
      const lateReply = createMockReply('corr-timeout', {
        result: { data: 'late' },
      });
      expect(() => consumeCallback(lateReply)).not.toThrow();
    });

    it('handles concurrent requests without cross-contamination', async () => {
      const request1 = client.request(
        'test.exchange',
        'key1',
        { data: 'req1' },
        { correlationId: 'corr-1' },
      );
      const request2 = client.request(
        'test.exchange',
        'key2',
        { data: 'req2' },
        { correlationId: 'corr-2' },
      );
      const request3 = client.request(
        'test.exchange',
        'key3',
        { data: 'req3' },
        { correlationId: 'corr-3' },
      );

      // Reply to all requests before advancing timers
      consumeCallback(createMockReply('corr-2', { result: 'response-2' }));
      consumeCallback(createMockReply('corr-3', { result: 'response-3' }));
      consumeCallback(createMockReply('corr-1', { result: 'response-1' }));

      await vi.runAllTimersAsync();

      await expect(request1).resolves.toBe('response-1');
      await expect(request2).resolves.toBe('response-2');
      await expect(request3).resolves.toBe('response-3');
    });

    it('rejects when reply contains error field', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.routing.key',
        { data: 'request' },
        { correlationId: 'corr-error' },
      );

      const reply = createMockReply('corr-error', {
        error: 'Server-side error occurred',
      });
      consumeCallback(reply);

      await expect(requestPromise).rejects.toThrow('Server-side error occurred');
      await vi.runAllTimersAsync();
    });

    it('generates correlationId when not provided', async () => {
      const requestPromise = client.request('test.exchange', 'test.key', {
        data: 'request',
      });

      // Extract the generated correlationId from the publish call
      const publishCall = vi.mocked(channel.publish).mock.calls[0];
      const correlationId = publishCall[3]?.correlationId as string;
      expect(correlationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // Send reply with the generated correlationId
      const reply = createMockReply(correlationId, { result: 'success' });
      consumeCallback(reply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('success');
    });

    it('ignores replies with no correlationId', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-valid' },
      );

      // Send reply with no correlationId
      const invalidReply = {
        content: Buffer.from(JSON.stringify({ result: 'data' }), 'utf8'),
        properties: {},
        fields: {},
      } as ConsumeMessage;
      consumeCallback(invalidReply);

      // Now send valid reply
      const validReply = createMockReply('corr-valid', { result: 'data' });
      consumeCallback(validReply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('data');
    });

    it('ignores replies for unknown correlationIds', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-known' },
      );

      // Send reply for different correlationId
      const unknownReply = createMockReply('corr-unknown', { result: 'data' });
      expect(() => consumeCallback(unknownReply)).not.toThrow();

      // Send valid reply
      const knownReply = createMockReply('corr-known', { result: 'data' });
      consumeCallback(knownReply);
      await vi.runAllTimersAsync();

      await expect(requestPromise).resolves.toBe('data');
    });

    it('rejects when reply is invalid JSON', async () => {
      const requestPromise = client.request(
        'test.exchange',
        'test.key',
        { data: 'request' },
        { correlationId: 'corr-bad-json' },
      );

      const badReply = {
        content: Buffer.from('not-json', 'utf8'),
        properties: { correlationId: 'corr-bad-json' },
        fields: {},
      } as ConsumeMessage;
      consumeCallback(badReply);

      await expect(requestPromise).rejects.toThrow();
      await vi.runAllTimersAsync();
    });
  });
});
