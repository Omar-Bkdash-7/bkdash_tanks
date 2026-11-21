import * as amqp from 'amqplib';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';

/**
 * Everything a service opens on ONE connection: its channels, the topology it
 * declares, its consumers, its RPC client/server and its outbox worker.
 *
 * `stop()` is called when the connection drops, so it must be tolerant of a
 * dead broker: cancel/close calls reject on a closed channel, and the
 * supervisor caps how long it waits for them.
 */
export interface MessagingSession {
  stop(): Promise<void>;
}

export interface MessagingSupervisorOptions {
  /** The broker URL (`amqp://…`). */
  url: string;
  /** Log and metric scope, e.g. `sales.rpc`; events are `<scope>.…`. */
  scope: string;
  /**
   * Opens the session on a live connection. Runs once at boot and again after
   * every reconnect, so it must declare the topology idempotently and build
   * fresh consumers — never reuse the previous session's channels.
   */
  session(connection: ChannelModel): Promise<MessagingSession>;
  /** The `amqp.connect` seam (tests pass a fake). */
  connect?(url: string): Promise<ChannelModel>;
  logger?: PinoLogger;
  /** First reconnect delay; doubles per failed attempt. Default 1 s. */
  initialDelayMs?: number;
  /** Ceiling of the doubling. Default 30 s. */
  maxDelayMs?: number;
}

const DEFAULT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
/** A channel killed by the broker never settles its close — cap every wait. */
const CLOSE_TIMEOUT_MS = 1_000;

/**
 * Keeps a service's broker wiring alive across a **broker restart**
 * (`kubectl rollout restart statefulset/rabbitmq`, a pod eviction, a network
 * blip).
 *
 * A consumer is a property of a channel, and a channel dies with its
 * connection: after RabbitMQ goes away every `basic.consume` is silently gone
 * and the queues keep filling while the service looks healthy. Booting once is
 * therefore not enough — this class owns the connection, and on `close` it
 * tears the dead session down and runs `session()` again on a fresh
 * connection, so the queues get their consumers and their declared topology
 * back without a pod restart.
 *
 * Reconnects back off geometrically (1 s, 2 s, 4 s … capped at 30 s) and never
 * stampede a broker that is still starting. The first connect is NOT retried:
 * a refused connect at boot is a configuration error, and the pod's own
 * restart policy is a better signal than a process that looks alive but serves
 * nothing.
 */
export class MessagingSupervisor {
  private connection?: ChannelModel;
  private session?: MessagingSession;
  private timer?: NodeJS.Timeout;
  /** Consecutive failed attempts; reset by every successful session. */
  private failures = 0;
  private reconnects = 0;
  private stopping = false;
  /** Invalidates an attempt that was in flight when `stop()` was called. */
  private generation = 0;

  constructor(private readonly options: MessagingSupervisorOptions) {}

  /** True while a live connection carries the session. */
  get connected(): boolean {
    return this.connection !== undefined;
  }

  /** How many times the session has been rebuilt after a drop. */
  get reconnectCount(): number {
    return this.reconnects;
  }

  /** Connects and opens the session; a failure here propagates (fail fast). */
  async start(): Promise<void> {
    this.stopping = false;
    const connection = await this.connect();
    await this.open(connection);
  }

  /** Stops reconnecting, closes the session and the connection. Idempotent. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.generation += 1;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.dropSession();
    const connection = this.connection;
    this.connection = undefined;
    await closeQuietly(connection);
  }

  private connect(): Promise<ChannelModel> {
    const connect =
      this.options.connect ?? ((url: string) => amqp.connect(url));
    return connect(this.options.url);
  }

  /**
   * Wires one connection and runs the session on it. A throw propagates: at
   * boot it stops the pod (a broken topology is not a degraded mode), and on a
   * reconnect the caller retries with backoff.
   */
  private async open(connection: ChannelModel): Promise<void> {
    this.generation += 1;
    this.connection = connection;
    const scope = this.options.scope;
    connection.on('error', (err: Error) => {
      // An 'error' is followed by 'close' when the connection is gone; log it
      // and let the close handler do the work.
      this.options.logger?.error(
        { scope, err: err.message },
        `${scope}.connection_error`,
      );
    });
    connection.on('close', () => {
      this.handleClose(connection);
    });

    try {
      this.session = await this.options.session(connection);
      this.failures = 0;
    } catch (error) {
      // Half-built session: nothing on this connection is usable, so drop it
      // and let the caller decide (throw at boot, retry with backoff after a
      // drop). `failures` is left alone — `scheduleReconnect` owns the count.
      this.session = undefined;
      if (this.connection === connection) {
        this.connection = undefined;
      }
      await closeQuietly(connection);
      throw error;
    }
  }

  private handleClose(connection: ChannelModel): void {
    // A connection we already replaced (or a close during shutdown) is not a
    // drop worth reacting to.
    if (this.stopping || this.connection !== connection) {
      return;
    }
    this.connection = undefined;
    const scope = this.options.scope;
    this.options.logger?.warn({ scope }, `${scope}.connection_closed`);
    void this.dropSession().then(() => this.scheduleReconnect());
  }

  private async dropSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session === undefined) {
      return;
    }
    // The session's channels died with the connection; its stop() may hang on
    // a cancel/close that will never settle, so it is bounded, not awaited
    // indefinitely.
    await Promise.race([
      session.stop().catch(() => undefined),
      new Promise<void>((resolve) => {
        setTimeout(resolve, CLOSE_TIMEOUT_MS).unref?.();
      }),
    ]);
  }

  private scheduleReconnect(): void {
    if (this.stopping) {
      return;
    }
    const initial = this.options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    const max = this.options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    const delayMs = Math.min(max, initial * 2 ** this.failures);
    this.failures += 1;
    const scope = this.options.scope;
    this.options.logger?.info(
      { scope, delayMs, attempt: this.failures },
      `${scope}.reconnect_scheduled`,
    );
    const timer = setTimeout(() => {
      this.timer = undefined;
      void this.attemptReconnect();
    }, delayMs);
    timer.unref?.();
    this.timer = timer;
  }

  private async attemptReconnect(): Promise<void> {
    if (this.stopping) {
      return;
    }
    const generation = this.generation;
    let connection: ChannelModel | undefined;
    try {
      connection = await this.connect();
      // stop() ran while the broker was being dialled: the new connection is
      // not ours to keep.
      if (this.stopping || generation !== this.generation) {
        await closeQuietly(connection);
        return;
      }
      await this.open(connection);
      this.reconnects += 1;
      const scope = this.options.scope;
      this.options.logger?.info(
        { scope, reconnects: this.reconnects },
        `${scope}.reconnected`,
      );
    } catch (error) {
      const scope = this.options.scope;
      this.options.logger?.warn(
        {
          scope,
          err: error instanceof Error ? error.message : String(error),
          attempt: this.failures,
        },
        `${scope}.reconnect_failed`,
      );
      if (!this.stopping) {
        this.scheduleReconnect();
      }
    }
  }
}

/** Closes a connection without letting a dead broker hang the caller. */
async function closeQuietly(
  connection: ChannelModel | undefined,
): Promise<void> {
  if (connection === undefined) {
    return;
  }
  await Promise.race([
    connection.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, CLOSE_TIMEOUT_MS).unref?.();
    }),
  ]);
}
