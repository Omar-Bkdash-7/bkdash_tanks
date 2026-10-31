import type { Message } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import {
  EVENTS_EXCHANGE,
  makeEventEnvelope,
  newEventId,
  type EventEnvelope,
} from '@bkdash/contracts';
import {
  EventPublisher,
  UnroutableMessageError,
  type EventPublisherOptions,
} from './publisher.js';

/**
 * Confirm channel double. Records publishes, queues their confirm callbacks
 * (async, like the real broker) and lets tests emit confirms/returns.
 */
class FakeConfirmChannel {
  readonly publishes: {
    exchange: string;
    routingKey: string;
    content: Buffer;
    properties: Record<string, unknown>;
  }[] = [];
  private readonly returnListeners: ((message: Message) => void)[] = [];
  private readonly callbacks: Array<(err: Error | null) => void> = [];

  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    properties: Record<string, unknown>,
    callback?: (err: Error | null) => void,
  ): boolean {
    this.publishes.push({ exchange, routingKey, content, properties });
    if (callback !== undefined) this.callbacks.push(callback);
    return true; // amqplib back-pressure boolean, NOT a confirm
  }

  /** Fires every outstanding confirm callback (broker ack, possibly batched). */
  confirm(err: Error | null = null): void {
    const outstanding = this.callbacks.splice(0);
    setImmediate(() => {
      for (const callback of outstanding) callback(err);
    });
  }

  /** Fires the `return` event for the last publish, then confirms it. */
  bounce(): void {
    const last = this.publishes.at(-1);
    if (last === undefined) throw new Error('nothing published');
    const message: Message = {
      content: Buffer.alloc(0),
      fields: {
        exchange: last.exchange,
        routingKey: last.routingKey,
        replyCode: 312,
        replyText: 'NO_ROUTE',
      } as unknown as Message['fields'],
      properties: Object.fromEntries(
        Object.entries(last.properties).filter(([, v]) => v !== undefined),
      ) as never,
    };
    setImmediate(() => {
      for (const listener of this.returnListeners) listener(message);
      // RabbitMQ confirms a returned message after the basic.return.
      this.confirm(null);
    });
  }

  on(event: string, listener: never): this {
    if (event === 'return') {
      this.returnListeners.push(listener as (message: Message) => void);
    }
    return this;
  }
}

function makePublisher() {
  const channel = new FakeConfirmChannel();
  const options: EventPublisherOptions = { channel: channel as never };
  const publisher = new EventPublisher(options);
  return { channel, publisher };
}

function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return makeEventEnvelope({
    type: 'sales.invoice.confirmed.v1',
    version: 1,
    occurredAt: '2026-10-31T09:30:00.000Z',
    producer: 'sales',
    correlationId: 'corr-42',
    actor: { role: 'accountant' },
    data: { invoiceId: 'inv-1' },
    ...overrides,
  });
}

describe('EventPublisher', () => {
  it('publishes to the design exchange with the event name as routing key', async () => {
    const { channel, publisher } = makePublisher();
    const env = envelope();
    const promise = publisher.publish(env);
    expect(channel.publishes).toHaveLength(1);
    expect(channel.publishes[0].exchange).toBe(EVENTS_EXCHANGE);
    expect(channel.publishes[0].routingKey).toBe('sales.invoice.confirmed.v1');
    expect(JSON.parse(String(channel.publishes[0].content))).toEqual(env);
    channel.confirm();
    await expect(promise).resolves.toBeUndefined();
  });

  it('sets persistent, confirmable JSON properties with causationId in the headers', async () => {
    const { channel, publisher } = makePublisher();
    const built = envelope({ causationId: newEventId() });
    const promise = publisher.publish(built);
    expect(channel.publishes[0].properties).toEqual({
      persistent: true,
      mandatory: true,
      contentType: 'application/json',
      timestamp: new Date(built.occurredAt).getTime(),
      messageId: built.id,
      correlationId: 'corr-42',
      headers: { causationId: built.causationId },
    });
    channel.confirm();
    await expect(promise).resolves.toBeUndefined();
  });

  it('resolves only after the broker confirm (post-await properties)', async () => {
    const { channel, publisher } = makePublisher();
    const promise = publisher.publish(envelope());
    // The publish must still be inflight before the callback fires.
    expect(publisher.pendingConfirms).toBe(1);
    channel.confirm();
    await promise;
    expect(publisher.pendingConfirms).toBe(0);
  });

  it('drains 50 concurrent publishes through the confirm sequence', async () => {
    const { channel, publisher } = makePublisher();
    const promises = Array.from({ length: 50 }, () => publisher.publish(envelope()));
    expect(publisher.pendingConfirms).toBe(50);
    // One broker ack with `multiple` flag settles the whole window.
    channel.confirm();
    await Promise.all(promises);
    expect(publisher.pendingConfirms).toBe(0);
  });

  it('reports unroutable publishes through the return event', async () => {
    const { channel, publisher } = makePublisher();
    const promise = publisher.publish(envelope()).then(
      () => {
        throw new Error('must not resolve — the message was returned');
      },
      (err: unknown) => err as UnroutableMessageError,
    );
    channel.bounce(); // basic.return …… then the confirm (no-op resolution)
    const error = await promise;
    expect(error).toBeInstanceOf(UnroutableMessageError);
    expect(error.replyCode).toBe(312);
    expect(error.replyText).toBe('NO_ROUTE');
    expect(error.routingKey).toBe('sales.invoice.confirmed.v1');
    expect(error.messageId).toBeTypeOf('string');
    expect(error.message).toContain('NO_ROUTE');
    expect(error.message).toContain('sales.invoice.confirmed.v1');
    await vi.waitFor(() => expect(publisher.pendingConfirms).toBe(0));
  });

  it('rejects with the confirm error when the broker nacks', async () => {
    const { channel, publisher } = makePublisher();
    const settled = publisher.publish(envelope()).then(
      () => null,
      (err: Error) => err,
    );
    channel.confirm(new Error('message nacked'));
    expect(await settled).toBeInstanceOf(Error);
  });

  it('validates envelopes before publishing', async () => {
    const { publisher } = makePublisher();
    await expect(publisher.publish({} as EventEnvelope)).rejects.toThrow();
  });
});
