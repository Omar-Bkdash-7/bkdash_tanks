import type { Channel, ConsumeMessage, Options } from 'amqplib';
import { InFlight } from './drain.js';

/**
 * The transport of the catalog's one ephemeral command
 * (docs/design/12-events.md, last paragraph): unlike events, a command
 * bypasses the outbox and the events exchange entirely — the publisher
 * writes it straight to the consumer's queue on the default exchange, with
 * a per-message TTL equal to the code lifetime. If notification does not
 * pick it up before the TTL, the broker silently drops it: a stale OTP
 * email is worse than no email (the code it announces is already dead).
 *
 * Error policy: **no DLQ, no retries.** A failed delivery is acked and
 * dropped (the row of record keeps status FAILED for review); redelivery
 * comes only from the broker's channel-level at-least-once semantics.
 */

export interface PublishEphemeralCommandOptions {
  /** Per-message TTL in milliseconds (e.g. the OTP code lifetime). */
  ttlMs: number;
  /** Stored on the message for tracing; never logged with payload data. */
  correlationId?: string;
  /** Stable message id for broker-side dedup and tracing. */
  messageId?: string;
}

export interface EphemeralPublishResult {
  queue: string;
  messageId: string | undefined;
  ttlMs: number;
}

/**
 * Asserts the consumer's queue for an ephemeral command: durable (the queue
 * definition survives a broker restart) but holding transient messages
 * (nothing is persisted to disk), with no dead-letter exchange and no retry
 * infrastructure — the design's "TTL queue, no DLQ" verbatim.
 */
export async function assertEphemeralQueue(
  channel: Channel,
  queue: string,
): Promise<void> {
  await channel.assertQueue(queue, { durable: true });
}

/**
 * Publishes one ephemeral command payload to `queue` (default exchange —
 * the routing key IS the queue name) and awaits the broker's accept so a
 * caller cannot publish into a closed channel without noticing.
 *
 * The message is non-persistent by design: losing it in a broker crash is
 * acceptable because its TTL makes it worthless moments later anyway.
 */
export async function publishEphemeralCommand<T>(
  channel: Channel,
  queue: string,
  payload: T,
  options: PublishEphemeralCommandOptions,
): Promise<EphemeralPublishResult> {
  if (!Number.isInteger(options.ttlMs) || options.ttlMs <= 0) {
    throw new RangeError(`ttlMs must be a positive integer, got ${options.ttlMs}`);
  }

  const content = Buffer.from(JSON.stringify(payload), 'utf8');
  const publishOptions: Options.Publish = {
    // Per-message expiration IS the TTL-queue mechanism of the design.
    expiration: String(options.ttlMs),
    persistent: false,
    contentType: 'application/json',
    contentEncoding: 'utf8',
    correlationId: options.correlationId,
    messageId: options.messageId,
    timestamp: Date.now(),
  };

  // Default exchange: routing key = queue name.
  channel.publish('', queue, content, publishOptions);

  return { queue, messageId: options.messageId, ttlMs: options.ttlMs };
}

/** Extra log fields a subclass may report about a failed delivery. */
export interface EphemeralProcessingErrorContext {
  /** Queue and routing metadata of the failed message. */
  queue: string;
  messageId: string | undefined;
  correlationId: string | undefined;
  /** The zod/JSON error message from parsing, when parse failed. */
  parseErrorMessage?: string;
  /** The handler's error message, when the handler failed. */
  handlerErrorMessage?: string;
}

/**
 * Abstract base class for ephemeral command consumers. Mirrors
 * `EventConsumer`'s discipline (manual ack, prefetch 10) with the command
 * error policy: parse failure or handler failure is logged, acked and
 * dropped — never nacked, never requeued, never dead-lettered.
 */
export abstract class EphemeralCommandConsumer<T> {
  protected readonly channel: Channel;
  protected readonly queue: string;
  private consumerTag: string | null = null;
  private readonly inFlight = new InFlight();

  constructor(channel: Channel, queue: string) {
    this.channel = channel;
    this.queue = queue;
  }

  /** Validate + narrow the raw payload (throws on an invalid command). */
  protected abstract parse(content: string): T;

  /** The command work — e.g. render an email and send it via SMTP. */
  protected abstract handle(command: T, message: ConsumeMessage): Promise<void>;

  /**
   * Observability hook for a dropped delivery. Implementations MUST NOT log
   * the message content (for the OTP command it contains the plaintext
   * code); metadata fields are provided instead.
   */
  protected abstract onProcessingError(
    context: EphemeralProcessingErrorContext,
  ): void;

  /**
   * Starts consuming: assert the queue (idempotent), apply prefetch 10 and
   * register the handler. Returns the consumer tag for shutdown.
   */
  async start(): Promise<string> {
    await assertEphemeralQueue(this.channel, this.queue);
    await this.channel.prefetch(10);
    const { consumerTag } = await this.channel.consume(
      this.queue,
      (message) => {
        if (message) {
          this.inFlight.add(this.processMessage(message));
        }
      },
      // Manual ack mode.
      { noAck: false },
    );
    this.consumerTag = consumerTag;
    return this.consumerTag;
  }

  /**
   * Cancels the registration made by {@link start} and lets an in-flight
   * command finish (M6.2): an OTP already being delivered must not be cut
   * mid-send, and a stuck handler is bounded by the grace period.
   */
  async stop(drainTimeoutMs?: number): Promise<void> {
    const consumerTag = this.consumerTag;
    this.consumerTag = null;
    if (consumerTag) {
      await this.channel.cancel(consumerTag).catch(() => undefined);
    }
    await this.inFlight.drain(drainTimeoutMs);
  }

  /**
   * Parse → handle → ack. Any failure is acked and dropped (never nacked
   * nor requeued): a TTL-queue command is worth at most one processing
   * chance, and a poison payload would otherwise spin forever. Parse and
   * handle are caught separately so an error is attributed to the right
   * phase; `errorMessage` caps the text and implementations must redact
   * content themselves (see {@link onProcessingError}).
   */
  protected async processMessage(message: ConsumeMessage): Promise<void> {
    let command: T;
    try {
      command = this.parse(message.content.toString('utf8'));
    } catch (error) {
      this.onProcessingError({
        queue: this.queue,
        messageId: message.properties.messageId,
        correlationId: message.properties.correlationId,
        parseErrorMessage: parseErrorMessage(error),
      });
      this.channel.ack(message);
      return;
    }

    try {
      await this.handle(command, message);
      this.channel.ack(message);
    } catch (error) {
      this.onProcessingError({
        queue: this.queue,
        messageId: message.properties.messageId,
        correlationId: message.properties.correlationId,
        handlerErrorMessage: errorMessage(error),
      });
      // Ack + drop: the design's "no DLQ, no retry" for ephemeral commands.
      this.channel.ack(message);
    }
  }
}

/** Bounded error text — error messages may embed untrusted input. */
function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/**
 * Parse errors are the one place where untrusted content can reach a log
 * line: V8's JSON.parse SyntaxError quotes a snippet of the input, which
 * for the OTP command IS the code. Such errors are replaced by fixed text;
 * deliberate `Error`s from a validating `parse` keep their (already
 * sanitized) message — e.g. a zod-issues summary that names fields, not
 * values.
 */
function parseErrorMessage(error: unknown): string {
  if (error instanceof SyntaxError) {
    return 'invalid JSON payload';
  }
  return errorMessage(error);
}
