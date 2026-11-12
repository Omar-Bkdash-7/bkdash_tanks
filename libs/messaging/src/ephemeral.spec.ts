import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import {
  assertEphemeralQueue,
  EphemeralCommandConsumer,
  publishEphemeralCommand,
} from './ephemeral.js';

function createMockChannel(): Channel {
  return {
    assertQueue: vi.fn().mockResolvedValue({ queue: 'q' }),
    prefetch: vi.fn().mockResolvedValue(undefined),
    consume: vi
      .fn()
      .mockResolvedValue({ consumerTag: 'ephemeral-tag' } as never),
    cancel: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn(),
    ack: vi.fn(),
  } as unknown as Channel;
}

function createMockMessage(
  content: string,
  properties: Record<string, unknown> = {},
): ConsumeMessage {
  return {
    content: Buffer.from(content, 'utf8'),
    properties,
    fields: {},
  } as unknown as ConsumeMessage;
}

interface FakeCommand {
  hello: string;
}

class TestConsumer extends EphemeralCommandConsumer<FakeCommand> {
  public parsed: FakeCommand[] = [];
  public handled = 0;
  public errors: Array<
    Parameters<EphemeralCommandConsumer<FakeCommand>['onProcessingError']>[0]
  > = [];

  protected parse(content: string): FakeCommand {
    return JSON.parse(content) as FakeCommand;
  }

  protected async handle(command: FakeCommand): Promise<void> {
    this.parsed.push(command);
    this.handled++;
  }

  protected onProcessingError(
    context: Parameters<
      EphemeralCommandConsumer<FakeCommand>['onProcessingError']
    >[0],
  ): void {
    this.errors.push(context);
  }
}

class ExplodingConsumer extends TestConsumer {
  protected async handle(): Promise<void> {
    throw new Error('SMTP dead');
  }
}

describe('publishEphemeralCommand', () => {
  let channel: Channel;
  beforeEach(() => {
    channel = createMockChannel();
  });

  it('publishes on the default exchange with the queue as routing key', () => {
    publishEphemeralCommand(channel, 'notification.otp.send', { hello: 'x' }, {
      ttlMs: 300_000,
      messageId: 'm-1',
      correlationId: 'c-1',
    });

    expect(channel.publish).toHaveBeenCalledExactlyOnceWith(
      '', // default exchange
      'notification.otp.send',
      expect.any(Buffer),
      expect.objectContaining({
        expiration: '300000',
        persistent: false,
        contentType: 'application/json',
        messageId: 'm-1',
        correlationId: 'c-1',
      }),
    );
  });

  it('serializes the payload as UTF-8 JSON', () => {
    publishEphemeralCommand(channel, 'q', { hello: 'مرحبا' }, { ttlMs: 1_000 });

    const content = vi.mocked(channel.publish).mock
      .calls[0]?.[2] as Buffer;
    expect(JSON.parse(content.toString('utf8'))).toEqual({ hello: 'مرحبا' });
  });

  it('rejects a non-positive or fractional TTL before publishing', async () => {
    await expect(
      publishEphemeralCommand(channel, 'q', {}, { ttlMs: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      publishEphemeralCommand(channel, 'q', {}, { ttlMs: -5 }),
    ).rejects.toThrow(RangeError);
    await expect(
      publishEphemeralCommand(channel, 'q', {}, { ttlMs: 1.5 }),
    ).rejects.toThrow(RangeError);
    expect(channel.publish).not.toHaveBeenCalled();
  });
});

describe('assertEphemeralQueue', () => {
  it('asserts a durable queue and nothing else', async () => {
    const channel = createMockChannel();
    await assertEphemeralQueue(channel, 'notification.otp.send');

    expect(channel.assertQueue).toHaveBeenCalledExactlyOnceWith(
      'notification.otp.send',
      { durable: true },
    );
  });
});

describe('EphemeralCommandConsumer', () => {
  let channel: Channel;
  beforeEach(() => {
    channel = createMockChannel();
  });

  it('start asserts the queue, applies prefetch 10 and consumes with manual ack', async () => {
    const consumer = new TestConsumer(channel, 'notification.otp.send');
    const tag = await consumer.start();

    expect(tag).toBe('ephemeral-tag');
    expect(channel.assertQueue).toHaveBeenCalledWith('notification.otp.send', {
      durable: true,
    });
    expect(channel.prefetch).toHaveBeenCalledWith(10);
    expect(channel.consume).toHaveBeenCalledWith(
      'notification.otp.send',
      expect.any(Function),
      { noAck: false },
    );
  });

  it('processMessage parses, handles and acks a valid command', async () => {
    const consumer = new TestConsumer(channel, 'q');
    const message = createMockMessage('{"hello":"world"}', { messageId: 'm' });
    await (
      consumer as unknown as { processMessage: (m: ConsumeMessage) => Promise<void> }
    ).processMessage(message);

    expect(consumer.handled).toBe(1);
    expect(consumer.parsed[0]).toEqual({ hello: 'world' });
    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('drops an unparseable payload: ack, no DLQ, no requeue, error hook called', async () => {
    const consumer = new TestConsumer(channel, 'q');
    const message = createMockMessage('not json {', { messageId: 'm2' });
    await (
      consumer as unknown as { processMessage: (m: ConsumeMessage) => Promise<void> }
    ).processMessage(message);

    expect(consumer.handled).toBe(0);
    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
    expect(consumer.errors).toHaveLength(1);
    expect(consumer.errors[0]).toMatchObject({
      queue: 'q',
      messageId: 'm2',
      parseErrorMessage: expect.any(String),
    });
    // The raw content must never reach the error hook (it may hold a code).
    expect(JSON.stringify(consumer.errors[0])).not.toContain('not json');
    // Never nack / never sendToQueue (no delay queues, no DLQ).
    expect(channel['nack']).toBeUndefined();
  });

  it('drops a handler failure the same way: ack + error hook, no retry', async () => {
    const consumer = new ExplodingConsumer(channel, 'q');
    const message = createMockMessage('{"hello":"world"}', {
      messageId: 'm3',
      correlationId: 'c3',
    });
    await (
      consumer as unknown as { processMessage: (m: ConsumeMessage) => Promise<void> }
    ).processMessage(message);

    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
    expect(consumer.errors[0]).toMatchObject({
      queue: 'q',
      messageId: 'm3',
      correlationId: 'c3',
      handlerErrorMessage: 'SMTP dead',
    });
    expect(consumer.errors[0].parseErrorMessage).toBeUndefined();
  });

  it('stop cancels the consumer registration', async () => {
    const consumer = new TestConsumer(channel, 'q');
    await consumer.start();
    await consumer.stop();
    expect(channel.cancel).toHaveBeenCalledWith('ephemeral-tag');
  });
});
