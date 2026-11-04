import type { Channel, ConsumeMessage } from 'amqplib';

/**
 * RPC server helper (docs/design/16-libs.md): consumes a request queue,
 * calls the handler, and replies with the same correlationId.
 *
 * - Queue is a durable classic queue (16-libs.md). RabbitMQ ≥ 4.2 deprecates
 *   transient non-exclusive queues and 4.3 closes connections that declare
 *   one (541 INTERNAL_ERROR), so an ephemeral request queue is not an option.
 * - Prefetch 1 for fair distribution across multiple servers.
 * - Manual ack after replying (even on error).
 * - Error responses send `{ error: message }` and ack the request.
 */
export class RpcServer {
  private readonly channel: Channel;

  constructor(channel: Channel) {
    this.channel = channel;
  }

  /**
   * Serves RPC requests on the given queue. Returns the consumer tag.
   *
   * @param queue - Queue name to consume from
   * @param handler - Handler function that receives parsed request and returns response
   */
  async serve<Req = unknown, Res = unknown>(
    queue: string,
    handler: (req: Req) => Promise<Res>,
  ): Promise<string> {
    await this.channel.assertQueue(queue, { durable: true });
    await this.channel.prefetch(1);

    const { consumerTag } = await this.channel.consume(
      queue,
      (message) => {
        if (message !== null) {
          void this.processRequest(message, handler);
        }
      },
      { noAck: false },
    );

    return consumerTag;
  }

  /** Cancels the consumer by tag. */
  async stop(consumerTag: string): Promise<void> {
    await this.channel.cancel(consumerTag);
  }

  private async processRequest<Req, Res>(
    message: ConsumeMessage,
    handler: (req: Req) => Promise<Res>,
  ): Promise<void> {
    const replyTo = message.properties.replyTo as string | undefined;
    const correlationId = message.properties.correlationId as
      | string
      | undefined;

    try {
      const text = message.content.toString('utf8');
      const request = JSON.parse(text) as Req;
      const response = await handler(request);

      if (replyTo !== undefined && correlationId !== undefined) {
        this.sendReply(replyTo, correlationId, { result: response });
      }

      await this.channel.ack(message);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      if (replyTo !== undefined && correlationId !== undefined) {
        this.sendReply(replyTo, correlationId, { error: errorMessage });
      }

      await this.channel.ack(message);
    }
  }

  private sendReply(
    replyTo: string,
    correlationId: string,
    payload: { result?: unknown; error?: string },
  ): void {
    this.channel.sendToQueue(
      replyTo,
      Buffer.from(JSON.stringify(payload), 'utf8'),
      {
        correlationId,
        contentType: 'application/json',
      },
    );
  }
}
