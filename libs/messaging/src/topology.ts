import type { Channel } from 'amqplib';
import { EVENTS_EXCHANGE } from '@bkdash/contracts';

/**
 * Wire topology of docs/design/12-events.md, set up **idempotently**: this runs
 * on every boot and a repeated run must be a no-op. All queues are durable
 * classic queues (quorum queues are optional later hardening — 16-libs.md).
 *
 * - exchange `bkdash.events` (topic, durable); the routing key is the full
 *   event name.
 * - one durable queue per (consumer, producer) pair named
 *   `<consumer>.<producer>`, bound to the exchange by the given patterns.
 * - one durable DLQ per queue named `<queue>.dlq`.
 * - three delay queues per queue (12-events retry policy: attempt 1 then three
 *   retries) named `<queue>.delay.<ms>`. Each holds messages for its configured
 *   TTL and dead-letters them straight back to the main queue (default
 *   exchange + `x-dead-letter-routing-key`). Delays are configurable in
 *   milliseconds so integration tests can use short ones.
 */

/** Retry delays of docs/design/12-events.md: 5 s, 30 s, then 5 min. */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 300_000];

export interface TopologyBinding {
  /** The consuming service name; queue names start with it. */
  consumer: string;
  /** The producing service name the patterns originate from. */
  producer: string;
  /** Topic patterns binding `<consumer>.<producer>` to the exchange. */
  patterns: string[];
}

export interface TopologyQueue {
  queue: string;
  dlq: string;
  patterns: string[];
  /** `${queue}.delay.<ms>` for every configured delay, same order. */
  delayQueues: string[];
}

export interface Topology {
  exchange: string;
  queues: TopologyQueue[];
}

export interface SetupTopologyOptions {
  bindings: TopologyBinding[];
  /** Defaults to the design's 5 s / 30 s / 5 min. */
  retryDelaysMs?: readonly number[];
  /** Defaults to `bkdash.events` for tests of alternative topologies. */
  exchange?: string;
}

export function queueArguments(queue: string, delayMs: number): Record<string, string | number> {
  return {
    'x-message-ttl': delayMs,
    'x-dead-letter-exchange': '',
    'x-dead-letter-routing-key': queue,
  };
}

/** The delay queue name for `delayMs` (12-events.md retry policy buckets). */
export function delayQueueName(queue: string, delayMs: number): string {
  return `${queue}.delay.${delayMs}`;
}

/** Declares the exchange and every queue/delay queue/DLQ of the bindings. */
export async function setupTopology(
  channel: Channel,
  options: SetupTopologyOptions,
): Promise<Topology> {
  const exchange = options.exchange ?? EVENTS_EXCHANGE;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;

  await channel.assertExchange(exchange, 'topic', { durable: true });

  const queues: TopologyQueue[] = [];
  for (const binding of options.bindings) {
    const queue = `${binding.consumer}.${binding.producer}`;

    await channel.assertQueue(queue, { durable: true });
    for (const pattern of binding.patterns) {
      await channel.bindQueue(queue, exchange, pattern);
    }
    await channel.assertQueue(`${queue}.dlq`, { durable: true });

    const delayQueues: string[] = [];
    for (const delayMs of retryDelaysMs) {
      const delayQueue = delayQueueName(queue, delayMs);
      await channel.assertQueue(delayQueue, {
        durable: true,
        arguments: queueArguments(queue, delayMs),
      });
      delayQueues.push(delayQueue);
    }

    queues.push({ queue, dlq: `${queue}.dlq`, patterns: [...binding.patterns], delayQueues });
  }

  return { exchange, queues };
}
