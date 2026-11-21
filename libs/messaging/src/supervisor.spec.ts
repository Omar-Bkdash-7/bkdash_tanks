import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { ChannelModel } from 'amqplib';
import {
  MessagingSupervisor,
  type MessagingSession,
} from './supervisor.js';

/**
 * A stand-in for amqplib's ChannelModel: only `on()` and `close()` matter to
 * the supervisor, and `close()` mimics the broker by emitting `close`.
 */
class FakeConnection extends EventEmitter {
  closed = false;

  async close(): Promise<void> {
    if (this.closed) {
      // amqplib's close rejects on an already-dead connection; the supervisor
      // must swallow that.
      throw new Error('Connection closed');
    }
    this.closed = true;
    this.emit('close');
  }

  /** What RabbitMQ does when it goes away. */
  drop(): void {
    this.closed = true;
    this.emit('close');
  }
}

interface Harness {
  supervisor: MessagingSupervisor;
  connections: FakeConnection[];
  sessions: Array<{ stops: number }>;
}

function harness(options: {
  sessionError?: () => Error | undefined;
  initialDelayMs?: number;
  maxDelayMs?: number;
} = {}): Harness {
  const connections: FakeConnection[] = [];
  const sessions: Array<{ stops: number }> = [];
  const supervisor = new MessagingSupervisor({
    url: 'amqp://fake',
    scope: 'test.rpc',
    initialDelayMs: options.initialDelayMs ?? 5,
    maxDelayMs: options.maxDelayMs ?? 20,
    connect: async () => {
      const connection = new FakeConnection();
      connections.push(connection);
      return connection as unknown as ChannelModel;
    },
    session: async (): Promise<MessagingSession> => {
      const failure = options.sessionError?.();
      if (failure !== undefined) {
        throw failure;
      }
      const record = { stops: 0 };
      sessions.push(record);
      return {
        stop: async () => {
          record.stops += 1;
        },
      };
    },
  });
  return { supervisor, connections, sessions };
}

/** Waits until `check()` is true, or fails the test after `timeoutMs`. */
async function waitFor(
  check: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('MessagingSupervisor', () => {
  it('opens one session at boot and reports itself connected', async () => {
    const { supervisor, connections, sessions } = harness();
    await supervisor.start();

    expect(connections).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(supervisor.connected).toBe(true);
    expect(supervisor.reconnectCount).toBe(0);
  });

  it('rebuilds the session after the connection closes', async () => {
    const { supervisor, connections, sessions } = harness();
    await supervisor.start();

    connections[0].drop();
    expect(supervisor.connected).toBe(false);

    await waitFor(() => sessions.length === 2);
    expect(connections).toHaveLength(2);
    expect(supervisor.connected).toBe(true);
    expect(supervisor.reconnectCount).toBe(1);
    // The dead session was torn down before the new one was built.
    expect(sessions[0].stops).toBe(1);
  });

  it('keeps recovering across repeated drops', async () => {
    const { supervisor, connections, sessions } = harness();
    await supervisor.start();

    connections[0].drop();
    await waitFor(() => sessions.length === 2);
    connections[1].drop();
    await waitFor(() => sessions.length === 3);

    expect(supervisor.reconnectCount).toBe(2);
    expect(supervisor.connected).toBe(true);
  });

  it('retries a refused reconnect instead of giving up', async () => {
    let attempts = 0;
    const connections: FakeConnection[] = [];
    let sessions = 0;
    const supervisor = new MessagingSupervisor({
      url: 'amqp://fake',
      scope: 'test.rpc',
      initialDelayMs: 5,
      maxDelayMs: 20,
      connect: async () => {
        attempts += 1;
        // The first dial after the drop fails, as a broker still starting
        // would; the second succeeds.
        if (attempts === 2) {
          throw new Error('ECONNREFUSED');
        }
        const connection = new FakeConnection();
        connections.push(connection);
        return connection as unknown as ChannelModel;
      },
      session: async () => {
        sessions += 1;
        return { stop: async () => undefined };
      },
    });

    await supervisor.start();
    connections[0].drop();
    await waitFor(() => sessions === 2);

    expect(attempts).toBe(3);
    expect(supervisor.connected).toBe(true);
    expect(supervisor.reconnectCount).toBe(1);
  });

  it('retries when the session cannot be rebuilt on the new connection', async () => {
    let failNextSession = false;
    let sessions = 0;
    const connections: FakeConnection[] = [];
    const supervisor = new MessagingSupervisor({
      url: 'amqp://fake',
      scope: 'test.rpc',
      initialDelayMs: 5,
      maxDelayMs: 20,
      connect: async () => {
        const connection = new FakeConnection();
        connections.push(connection);
        return connection as unknown as ChannelModel;
      },
      session: async () => {
        if (failNextSession) {
          failNextSession = false;
          throw new Error('declare refused');
        }
        sessions += 1;
        return { stop: async () => undefined };
      },
    });

    await supervisor.start();
    failNextSession = true;
    connections[0].drop();
    await waitFor(() => sessions === 2);

    // A connection whose session failed was closed, not leaked.
    expect(connections[1].closed).toBe(true);
    expect(supervisor.connected).toBe(true);
  });

  it('stop() closes the connection and cancels a pending reconnect', async () => {
    const { supervisor, connections, sessions } = harness({
      initialDelayMs: 20,
      maxDelayMs: 20,
    });
    await supervisor.start();
    connections[0].drop();
    expect(supervisor.connected).toBe(false);

    await supervisor.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(sessions).toHaveLength(1);
    expect(supervisor.connected).toBe(false);
  });

  it('stop() is idempotent and tolerates an already-dead connection', async () => {
    const { supervisor, connections } = harness();
    await supervisor.start();
    connections[0].drop();

    await expect(supervisor.stop()).resolves.toBeUndefined();
    await expect(supervisor.stop()).resolves.toBeUndefined();
  });

  it('fails fast when the first connect is refused', async () => {
    const supervisor = new MessagingSupervisor({
      url: 'amqp://fake',
      scope: 'test.rpc',
      connect: async () => {
        throw new Error('ECONNREFUSED');
      },
      session: async () => ({ stop: async () => undefined }),
    });
    await expect(supervisor.start()).rejects.toThrow('ECONNREFUSED');
  });

  it('fails fast when the boot session cannot be built', async () => {
    const supervisor = new MessagingSupervisor({
      url: 'amqp://fake',
      scope: 'test.rpc',
      connect: async () => new FakeConnection() as unknown as ChannelModel,
      session: async () => {
        throw new Error('declare refused');
      },
    });
    await expect(supervisor.start()).rejects.toThrow('declare refused');
  });
});
