import { startRabbitMq, type StartedRabbitMq } from '@bkdash/testing';
import * as amqp from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MessagingSupervisor } from './supervisor.js';

/**
 * The regression this fixes (M4 review): every service opened its channels and
 * consumers in `onApplicationBootstrap` and never again, so a broker restart
 * left the queues without consumers — `auth.otp.verify` showed one message and
 * zero consumers — and the only cure was rolling every deployment.
 *
 * The broker is taken away and brought back at the SAME address
 * (`rabbitmqctl stop_app` / `start_app`): every client connection dies exactly
 * as it does when the pod restarts, while the host and port stay put, which is
 * what a service's configured `amqp://…` URL assumes. (Restarting the
 * container itself would hand the test a new mapped port, testing Docker's
 * port allocator rather than the service's recovery.) No process restart, no
 * second bootstrap: the same supervisor instance must consume again.
 */

const QUEUE = 'supervisor.reconnect.test';

describe('MessagingSupervisor (reconnect, integration)', () => {
  let broker: StartedRabbitMq;
  let supervisor: MessagingSupervisor | undefined;
  const received: string[] = [];

  /** Polls until `check()` holds, or fails the test with what it waited for. */
  async function waitFor(
    check: () => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) {
        throw new Error(`waitFor timed out: ${what}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Publishes on its own connection, so a stale channel cannot mask the test. */
  async function publish(body: string): Promise<void> {
    const connection = await amqp.connect(broker.url);
    try {
      const channel = await connection.createChannel();
      channel.sendToQueue(QUEUE, Buffer.from(body), { persistent: true });
      await channel.close();
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  beforeAll(async () => {
    broker = await startRabbitMq();
  }, 180_000);

  afterAll(async () => {
    await supervisor?.stop().catch(() => undefined);
    await broker?.stop().catch(() => undefined);
  }, 60_000);

  it(
    'consumes again on the same queue after the broker comes back',
    async () => {
      let sessions = 0;
      supervisor = new MessagingSupervisor({
        url: broker.url,
        scope: 'test.reconnect',
        // Fast ladder: the broker is back in seconds, and the point of the
        // test is the rebind, not the backoff.
        initialDelayMs: 100,
        maxDelayMs: 500,
        session: async (connection) => {
          const channel = await connection.createChannel();
          // Declared again on every session, which is the idempotent topology
          // the real runners run.
          await channel.assertQueue(QUEUE, { durable: true });
          const { consumerTag } = await channel.consume(
            QUEUE,
            (message) => {
              if (message === null) return;
              received.push(message.content.toString());
              channel.ack(message);
            },
            { noAck: false },
          );
          sessions += 1;
          return {
            stop: async () => {
              await channel.cancel(consumerTag).catch(() => undefined);
              await channel.close().catch(() => undefined);
            },
          };
        },
      });

      await supervisor.start();
      await publish('before the restart');
      await waitFor(
        () => received.includes('before the restart'),
        30_000,
        'the first message',
      );

      // The broker's process goes away: every connection and every consumer
      // with it. Its address stays the same, so a service's configured URL is
      // still right.
      const stopped = await broker.container.exec([
        'rabbitmqctl',
        'stop_app',
      ]);
      expect(stopped.exitCode).toBe(0);
      await waitFor(
        () => !supervisor?.connected,
        30_000,
        'the supervisor to notice the drop',
      );

      const started = await broker.container.exec([
        'rabbitmqctl',
        'start_app',
      ]);
      expect(started.exitCode).toBe(0);
      await waitFor(
        () => supervisor?.connected === true,
        90_000,
        'the supervisor to reconnect',
      );
      await waitFor(
        () => supervisor?.reconnectCount === 1,
        30_000,
        'one completed reconnect',
      );

      // The queue has its consumer back: a message published now is consumed
      // by the session built after the drop.
      await publish('after the restart');
      await waitFor(
        () => received.includes('after the restart'),
        30_000,
        'a message published after the broker came back',
      );

      expect(sessions).toBe(2);
      expect(received).toEqual(['before the restart', 'after the restart']);
    },
    180_000,
  );
});
