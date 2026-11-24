import type { Channel, ConsumeMessage } from 'amqplib';
import { eventsFailedTotal, eventsProcessedTotal } from '@bkdash/common';
import { parseEventEnvelope, type EventEnvelope } from '@bkdash/contracts';
import { InFlight } from './drain.js';
import { RETRY_DELAYS_MS, delayQueueName } from './topology.js';

/**
 * An error that can NEVER succeed on retry: the message itself says something
 * the consumer cannot honour (a currency with no account, a reference to a
 * document that does not exist). It goes straight to the DLQ — the three delay
 * retries would re-read the same unchanged data and only delay the alert.
 *
 * This is for a message the system will not accept, NOT for a dependency that
 * is momentarily down: a database or Redis failure must keep its retries.
 */
export class PoisonMessageError extends Error {
  readonly poison = true;

  constructor(message: string) {
    super(message);
    this.name = 'PoisonMessageError';
  }
}

/**
 * Abstract base class for event consumers (docs/design/12-events.md retry
 * policy): manual ack, prefetch 10, retry tracking via x-retry-count header.
 *
 * - Parse failure (invalid JSON or envelope): straight to DLQ, no retries.
 * - Handler failure: publish to delay queue (attempts 0-2) or DLQ (attempt 3+),
 *   then ack the original.
 * - Never nack a message; always ack after routing to delay/DLQ manually.
 *
 * DLQ messages preserve all original headers plus x-retry-count and
 * x-error-reason.
 */
export abstract class EventConsumer {
  protected readonly channel: Channel;
  protected readonly queue: string;
  protected readonly dlq: string;
  protected readonly retryDelaysMs: readonly number[];
  protected readonly delayQueues: string[];
  private consumerTag?: string;
  private readonly inFlight = new InFlight();

  constructor(
    channel: Channel,
    queue: string,
    dlq: string,
    retryDelaysMs: readonly number[] = RETRY_DELAYS_MS,
  ) {
    this.channel = channel;
    this.queue = queue;
    this.dlq = dlq;
    this.retryDelaysMs = retryDelaysMs;
    this.delayQueues = retryDelaysMs.map((delayMs) =>
      delayQueueName(queue, delayMs),
    );
  }

  /** Subclasses implement the business logic here. */
  protected abstract handleEnvelope(envelope: EventEnvelope): Promise<void>;

  /** Starts consuming with prefetch 10 and returns the consumer tag. */
  async start(): Promise<string> {
    await this.channel.prefetch(10);
    const { consumerTag } = await this.channel.consume(
      this.queue,
      (message) => {
        if (message !== null) {
          this.inFlight.add(this.processMessage(message));
        }
      },
      { noAck: false },
    );
    this.consumerTag = consumerTag;
    return consumerTag;
  }

  /**
   * Cancels the consumer and lets the handlers already delivered finish
   * (M6.2). A handler cancelled mid-transaction would lose its ack and be
   * redelivered; a bounded wait keeps a dead dependency from holding the pod
   * past its termination grace period.
   */
  async stop(
    consumerTag: string | undefined = this.consumerTag,
    drainTimeoutMs?: number,
  ): Promise<void> {
    this.consumerTag = undefined;
    if (consumerTag !== undefined) {
      await this.channel.cancel(consumerTag).catch(() => undefined);
    }
    await this.inFlight.drain(drainTimeoutMs);
  }

  private async processMessage(message: ConsumeMessage): Promise<void> {
    const retryCount =
      (message.properties.headers?.['x-retry-count'] as number | undefined) ??
      0;

    try {
      const text = message.content.toString('utf8');
      const parsed: unknown = JSON.parse(text);
      const envelope = parseEventEnvelope(parsed);
      await this.handleEnvelope(envelope);
      await this.channel.ack(message);
      eventsProcessedTotal.inc({ event: envelope.type });
    } catch (error) {
      await this.handleFailure(message, retryCount, error);
    }
  }

  private async handleFailure(
    message: ConsumeMessage,
    retryCount: number,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    // The routing key is the full event name; a parse failure has no envelope
    // to read it from, so the key is the only label available either way.
    const event = message.fields.routingKey || 'unknown';

    // Poison message (parse/validation failure) or exhausted retries → DLQ
    if (
      this.isPoisonMessage(error) ||
      retryCount >= this.retryDelaysMs.length
    ) {
      await this.sendToDlq(message, retryCount, reason);
      await this.channel.ack(message);
      eventsFailedTotal.inc({ event, reason: 'dlq' });
      return;
    }

    // Retriable failure → delay queue
    await this.sendToDelayQueue(message, retryCount);
    await this.channel.ack(message);
    eventsFailedTotal.inc({ event, reason: 'retry' });
  }

  private isPoisonMessage(error: unknown): boolean {
    if (error instanceof PoisonMessageError) return true;
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { poison?: unknown }).poison === true
    ) {
      return true;
    }
    if (error instanceof Error) {
      // JSON parse errors
      if (error instanceof SyntaxError) return true;
      // Zod validation errors have a name property
      if (error.name === 'ZodError') return true;
    }
    return false;
  }

  private async sendToDelayQueue(
    message: ConsumeMessage,
    retryCount: number,
  ): Promise<void> {
    const delayQueue = this.delayQueues[retryCount];
    const headers = {
      ...message.properties.headers,
      'x-retry-count': retryCount + 1,
    };

    this.channel.sendToQueue(delayQueue, message.content, {
      headers,
      persistent: true,
    });
  }

  private async sendToDlq(
    message: ConsumeMessage,
    retryCount: number,
    reason: string,
  ): Promise<void> {
    const headers = {
      ...message.properties.headers,
      'x-retry-count': retryCount,
      'x-error-reason': reason,
    };

    this.channel.sendToQueue(this.dlq, message.content, {
      headers,
      persistent: true,
    });
  }
}
