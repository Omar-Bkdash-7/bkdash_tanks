import type { Channel, ConsumeMessage } from 'amqplib';
import { newEventId } from '@bkdash/contracts';

/** Direct Reply-To pseudo-queue for efficient RPC replies. */
const REPLY_QUEUE = 'amq.rabbitmq.reply-to';

export interface RpcRequestOptions {
  /** Override default timeout for this request. */
  timeoutMs?: number;
  /** Provide explicit correlation id (defaults to generated UUID v7). */
  correlationId?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * RPC client over RabbitMQ using Direct Reply-To (docs/design/16-libs.md):
 * one long-lived reply consumer, pending correlation ids, timeout handling.
 *
 * - Replies are matched by correlationId.
 * - Error responses (reply has `error` field) reject the promise.
 * - Timeout rejects and cleans up the pending map.
 * - Supports concurrent requests.
 */
export class RpcClient {
  private readonly channel: Channel;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private consumerTag?: string;

  constructor(channel: Channel, timeoutMs: number = 5000) {
    this.channel = channel;
    this.defaultTimeoutMs = timeoutMs;
  }

  /** Starts the reply consumer on the Direct Reply-To queue. */
  async start(): Promise<void> {
    const { consumerTag } = await this.channel.consume(
      REPLY_QUEUE,
      (message) => {
        if (message !== null) {
          this.handleReply(message);
        }
      },
      { noAck: true },
    );
    this.consumerTag = consumerTag;
  }

  /** Cancels the reply consumer. */
  async stop(): Promise<void> {
    if (this.consumerTag !== undefined) {
      await this.channel.cancel(this.consumerTag);
      this.consumerTag = undefined;
    }
  }

  /**
   * Sends an RPC request and resolves with the reply data or rejects on
   * timeout or server error.
   */
  async request<T = unknown>(
    exchange: string,
    routingKey: string,
    payload: unknown,
    options: RpcRequestOptions = {},
  ): Promise<T> {
    const correlationId = options.correlationId ?? newEventId();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(correlationId);
        reject(
          new Error(
            `RPC request timeout after ${timeoutMs}ms (correlationId: ${correlationId})`,
          ),
        );
      }, timeoutMs);

      this.pending.set(correlationId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.channel.publish(
        exchange,
        routingKey,
        Buffer.from(JSON.stringify(payload), 'utf8'),
        {
          replyTo: REPLY_QUEUE,
          correlationId,
          contentType: 'application/json',
          persistent: false,
        },
      );
    });
  }

  private handleReply(message: ConsumeMessage): void {
    const correlationId = message.properties.correlationId as
      | string
      | undefined;
    if (correlationId === undefined) return;

    const pending = this.pending.get(correlationId);
    if (pending === undefined) return;

    this.pending.delete(correlationId);
    clearTimeout(pending.timer);

    try {
      const text = message.content.toString('utf8');
      const reply = JSON.parse(text) as { error?: string; result?: unknown };

      if (reply.error !== undefined) {
        pending.reject(new Error(reply.error));
      } else {
        pending.resolve(reply.result);
      }
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? error
          : new Error('Failed to parse RPC reply'),
      );
    }
  }
}
