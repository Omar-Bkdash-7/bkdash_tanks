import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EVENTS_EXCHANGE,
  makeEventEnvelope,
  type EventEnvelope,
} from '@bkdash/contracts';
import { startRabbitMq, type StartedRabbitMq } from '@bkdash/testing';
import { EventPublisher, UnroutableMessageError } from './publisher.js';
import {
  delayQueueName,
  queueArguments,
  setupTopology,
  type TopologyBinding,
} from './topology.js';

/** Wiring under test: `stock` and `notifier` both consume from `inventory`. */
const bindings: TopologyBinding[] = [
  {
    consumer: 'stock',
    producer: 'inventory',
    // Topic `*` matches exactly ONE whole word (no partial prefixes), so the
    // distinct events are bound by their full names — 12-events idiom.
    patterns: [
      'inventory.movements-applied.v1',
      'inventory.movements-rejected.v1',
      'inventory.reservation-applied.v1',
    ],
  },
  {
    consumer: 'notifier',
    producer: 'inventory',
    patterns: ['inventory.stock-low.v1'],
  },
];

const retryDelaysMs = [200, 300, 400]; // milliseconds, configurable in tests
const queueName = `${bindings[0].consumer}.${bindings[0].producer}`;

function makeEvent(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return makeEventEnvelope({
    type: 'inventory.movements-applied.v1',
    version: 1,
    producer: 'inventory',
    occurredAt: new Date().toISOString(),
    correlationId: `corr-${Date.now()}`,
    actor: { role: 'clerk' },
    data: { sourceId: 'src-1', totalValueBase: '7500000' },
    ...overrides,
  });
}

/**
 * M0.7.1 verification against a real broker (docs/tasks/m0.md):
 * 1. topology setup can run twice,
 * 2. a published event reaches a bound queue,
 * 3. an unroutable publish is reported rather than silently lost,
 * 4. publishing awaits the broker confirm.
 */
describe('topology + EventPublisher over a real RabbitMQ (integration)', () => {
  let rabbit: StartedRabbitMq;
  let connection: ChannelModel;
  let channel: Channel;
  let publisher: EventPublisher;

  beforeAll(async () => {
    rabbit = await startRabbitMq();
    connection = await amqp.connect(rabbit.url);
    channel = await connection.createChannel();
    publisher = new EventPublisher({
      channel: await connection.createConfirmChannel(),
    });
  });

  it('1. sets up the topology and a second run is a no-op', async () => {
    const first = await setupTopology(channel, { bindings, retryDelaysMs });
    expect(first.exchange).toBe(EVENTS_EXCHANGE);
    expect(first.queues.map((entry) => entry.queue)).toEqual(
      bindings.map((binding) => `${binding.consumer}.${binding.producer}`),
    );

    // Second run, same options: a divergent re-assertion would kill the
    // channel with a 406 precondition failure.
    await expect(setupTopology(channel, { bindings, retryDelaysMs })).resolves.toBeDefined();

    // Every queue type exists (passive checks throw on a missing queue).
    for (const queue of bindings.map((b) => `${b.consumer}.${b.producer}`)) {
      await expect(channel.checkQueue(queue)).resolves.toBeDefined();
      await expect(channel.checkQueue(`${queue}.dlq`)).resolves.toBeDefined();
    }
    for (const ms of retryDelaysMs) {
      await expect(channel.checkQueue(delayQueueName(queueName, ms))).resolves.toBeDefined();
    }
  });

  it('2. delivers a published event to every bound queue with the right properties', async () => {
    // Purge any leftover messages from previous tests
    await channel.purgeQueue('stock.inventory');
    await channel.purgeQueue('notifier.inventory');

    // Publish an event that matches stock.inventory binding
    const stockEvent = makeEvent();
    await publisher.publish(stockEvent);

    // Publish an event that matches notifier.inventory binding
    const notifierEvent = makeEvent({
      type: 'inventory.stock-low.v1',
      data: { itemId: 'item-1', sku: 'SKU-001', onHand: '5', minStockLevel: '10' },
    });
    await publisher.publish(notifierEvent);

    // Small delay to ensure message routing completed
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Check stock.inventory received the first event
    const stockMessage = await channel.get('stock.inventory', { noAck: true });
    expect(stockMessage).not.toBe(false);
    if (stockMessage === false) throw new Error('no message in stock.inventory');
    expect(JSON.parse(String(stockMessage.content))).toEqual(stockEvent);
    expect(stockMessage.properties.deliveryMode).toBe(2); // persistent
    expect(stockMessage.properties.contentType).toBe('application/json');
    expect(stockMessage.properties.messageId).toBe(stockEvent.id);
    expect(stockMessage.properties.correlationId).toBe(stockEvent.correlationId);
    expect(stockMessage.properties.timestamp).toBe(new Date(stockEvent.occurredAt).getTime());

    // Check notifier.inventory received the second event
    const notifierMessage = await channel.get('notifier.inventory', { noAck: true });
    expect(notifierMessage).not.toBe(false);
    if (notifierMessage === false) throw new Error('no message in notifier.inventory');
    expect(JSON.parse(String(notifierMessage.content))).toEqual(notifierEvent);
    expect(notifierMessage.properties.deliveryMode).toBe(2);
    expect(notifierMessage.properties.contentType).toBe('application/json');
    expect(notifierMessage.properties.messageId).toBe(notifierEvent.id);
    expect(notifierMessage.properties.correlationId).toBe(notifierEvent.correlationId);
    expect(notifierMessage.properties.timestamp).toBe(new Date(notifierEvent.occurredAt).getTime());

    expect(publisher.pendingConfirms).toBe(0);
  });

  it('3. reports an unroutable publish instead of silently losing it', async () => {
    const event = makeEvent({
      type: 'hr.wage.paid.v1', // nothing is bound for hr
      producer: 'hr',
      version: 1,
      data: {},
    });

    const settled = publisher.publish(event).then(
      () => {
        throw new Error('unroutable publish must not resolve');
      },
      (err: unknown) => err,
    );

    const error = (await settled) as UnroutableMessageError;
    expect(error).toBeInstanceOf(UnroutableMessageError);
    expect(error.replyCode).toBe(312); // NO_ROUTE
    expect(error.routingKey).toBe('hr.wage.paid.v1');
    expect(error.exchange).toBe(EVENTS_EXCHANGE);
    expect(error.messageId).toBe(event.id);
    expect(error.message).toContain('NO_ROUTE');

    // Nothing silently landed anywhere we know about.
    for (const queue of ['stock.inventory', 'notifier.inventory', 'stock.inventory.dlq']) {
      expect(await channel.get(queue, { noAck: true })).toBe(false);
    }
  });

  it('4. awaiting publish() awaits the broker confirm', async () => {
    // Publishing 20 without awaiting must leave 20 outstanding confirms, so
    // the resolution really is sequenced behind broker acks (an eager resolve
    // would show pendingConfirms drop below 20 before the first await).
    const pending: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      pending.push(publisher.publish(makeEvent()));
      expect(publisher.pendingConfirms).toBe(i + 1);
    }

    await Promise.all(pending);
    await publisher.flush();
    expect(publisher.pendingConfirms).toBe(0);
  });

  it('delay queues dead-letter straight back to the main queue', async () => {
    // Purge leftover messages from test 4 (published 20 events that were never consumed)
    await channel.purgeQueue(queueName);

    const delayQueue = delayQueueName(queueName, retryDelaysMs[0]);
    const testEvent = makeEvent();
    await channel.sendToQueue(delayQueue, Buffer.from(JSON.stringify(testEvent)), {
      persistent: true,
    });

    // The broker holds it for the queue TTL, then dead-letters it via the
    // default exchange + x-dead-letter-routing-key into the main queue.
    let message = await channel.get(queueName, { noAck: true });
    for (let i = 0; i < 50 && message === false; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      message = await channel.get(queueName, { noAck: true });
    }
    if (message === false) {
      throw new Error('delay queue never dead-letters into the main queue');
    }
    expect(JSON.parse(String(message.content))).toEqual(testEvent);
  });

  it('equal re-assertions are idempotent while divergent ones fail 406', async () => {
    // A dedicated throwaway channel: the 406 below closes it.
    const probe = await connection.createChannel();
    // Listening before the divergent assert is REQUIRED: amqplib emits the
    // channel 'error' event when the broker closes a channel; without a
    // listener it turns into an uncaught exception.
    const probeError = new Promise<Error>((resolve) => {
      probe.on('error', (err: Error) => resolve(err));
    });

    await probe.assertQueue('idempotent.probe', { durable: true });
    const delayQueue = 'idempotent.probe.delay.250';
    const delayArgs = {
      durable: true,
      arguments: queueArguments('idempotent.probe', 250),
    };
    await probe.assertQueue(delayQueue, delayArgs);

    // Equal → fine (the same idempotency the twice-setup run relies on).
    await expect(probe.assertQueue(delayQueue, delayArgs)).resolves.toBeDefined();

    // Divergent → the broker closes the channel (406 PRECONDITION_FAILED) and
    // amqplib surfaces it through BOTH the RPC rejection and the 'error' event.
    const divergent = {
      ...delayArgs,
      arguments: { ...delayArgs.arguments, 'x-message-ttl': 999 },
    };
    await probe.assertQueue(delayQueue, divergent).catch(() => undefined);
    const error = await probeError;
    expect((error as unknown as { code: number }).code).toBe(406);
    expect(error.message).toContain("inequivalent arg 'x-message-ttl'");
    await probe.close().catch(() => undefined);
  });

  afterAll(async () => {
    await channel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
    await rabbit?.stop();
  });
});
