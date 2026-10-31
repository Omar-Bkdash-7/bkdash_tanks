import type { Channel } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import {
  delayQueueName,
  queueArguments,
  RETRY_DELAYS_MS,
  setupTopology,
  type SetupTopologyOptions,
} from './topology.js';

/** Records every topology call of a fake promise-API channel. */
function makeFakeChannel() {
  const calls: { op: string; args: unknown[] }[] = [];
  const fake = {
    assertExchange: vi.fn(async (...args: unknown[]) => {
      calls.push({ op: 'assertExchange', args });
      return { exchange: args[0] };
    }),
    assertQueue: vi.fn(async (...args: unknown[]) => {
      calls.push({ op: 'assertQueue', args });
      return { queue: args[0], messageCount: 0, consumerCount: 0 };
    }),
    bindQueue: vi.fn(async (...args: unknown[]) => {
      calls.push({ op: 'bindQueue', args });
      return {};
    }),
  };
  return { fake: fake as unknown as Channel, calls };
}

const bindings: SetupTopologyOptions['bindings'] = [
  {
    consumer: 'stock',
    producer: 'inventory',
    patterns: [
      'inventory.movements-applied.v1',
      'inventory.movements-rejected.v1',
      'inventory.reservation-applied.v1',
    ],
  },
];

describe('setupTopology', () => {
  it('declares a durable topic exchange and the (consumer, producer) queue', async () => {
    const { fake, calls } = makeFakeChannel();

    const topology = await setupTopology(fake, {
      bindings,
      retryDelaysMs: [100, 200, 300],
    });

    expect(topology.exchange).toBe('bkdash.events');
    expect(calls.filter((c) => c.op === 'assertExchange')).toEqual([
      { op: 'assertExchange', args: ['bkdash.events', 'topic', { durable: true }] },
    ]);

    expect(calls.some((c) => c.op === 'assertQueue' && c.args[0] === 'stock.inventory'))
      .toBe(true);
    const mainAssert = calls.find(
      (c) => c.op === 'assertQueue' && c.args[0] === 'stock.inventory',
    );
    expect(mainAssert?.args[1]).toEqual({ durable: true });
  });

  it('binds every pattern of a binding', async () => {
    const { fake, calls } = makeFakeChannel();
    await setupTopology(fake, { bindings, retryDelaysMs: [100, 200, 300] });

    const bound = calls
      .filter((c) => c.op === 'bindQueue')
      .map((c) => c.args.slice(0, 3));
    expect(bound).toEqual([
      ['stock.inventory', 'bkdash.events', 'inventory.movements-applied.v1'],
      ['stock.inventory', 'bkdash.events', 'inventory.movements-rejected.v1'],
      ['stock.inventory', 'bkdash.events', 'inventory.reservation-applied.v1'],
    ]);
  });

  it('creates the DLQ and one delay queue per configured delay with DLX wiring', async () => {
    const { fake, calls } = makeFakeChannel();

    const topology = await setupTopology(fake, {
      bindings,
      retryDelaysMs: [100, 200, 300],
    });

    expect(topology.queues).toEqual([
      {
        queue: 'stock.inventory',
        dlq: 'stock.inventory.dlq',
        patterns: [
          'inventory.movements-applied.v1',
          'inventory.movements-rejected.v1',
          'inventory.reservation-applied.v1',
        ],
        delayQueues: [
          'stock.inventory.delay.100',
          'stock.inventory.delay.200',
          'stock.inventory.delay.300',
        ],
      },
    ]);

    const dlq = calls.find((c) => c.op === 'assertQueue' && c.args[0] === 'stock.inventory.dlq');
    expect(dlq?.args[1]).toEqual({ durable: true });

    for (const ms of [100, 200, 300]) {
      const delayQueue = calls.find(
        (c) => c.op === 'assertQueue' && c.args[0] === `stock.inventory.delay.${ms}`,
      );
      expect(delayQueue?.args[1]).toEqual({
        durable: true,
        arguments: {
          'x-message-ttl': ms,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': 'stock.inventory',
        },
      });
    }
  });

  it('defaults to the 5 s / 30 s / 5 min design delays', async () => {
    const { fake, calls } = makeFakeChannel();
    await setupTopology(fake, { bindings });

    const names = calls
      .filter((c) => c.op === 'assertQueue')
      .map((c) => c.args[0] as string)
      .filter((n) => String(n).includes('.delay.'));
    expect(names).toEqual(
      RETRY_DELAYS_MS.map((ms) => `stock.inventory.delay.${ms}`),
    );
  });

  it('is idempotent: a second identical run makes identical declarations', async () => {
    const first = makeFakeChannel();
    const second = makeFakeChannel();
    const options = { bindings, retryDelaysMs: [100, 200, 300] };

    await setupTopology(first.fake, options);
    await setupTopology(second.fake, options);

    // Same ops and names in the same order — real assert* calls are therefore
    // replayable on the same broker (no 406 precondition disagreement).
    expect(first.calls).toEqual(second.calls);
  });

  it('names delay queues and builds DLX arguments for consumers (M0.7.2)', () => {
    expect(delayQueueName('stock.inventory', 5000)).toBe('stock.inventory.delay.5000');
    expect(queueArguments('stock.inventory', 5000)).toEqual({
      'x-message-ttl': 5000,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': 'stock.inventory',
    });
  });
});
