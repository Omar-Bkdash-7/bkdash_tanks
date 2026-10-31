import type { ConfirmChannel } from 'amqplib';
import {
  EVENTS_EXCHANGE,
  eventEnvelopeSchema,
  type EventEnvelope,
} from '@bkdash/contracts';

export interface EventPublisherOptions {
  channel: ConfirmChannel;
  /** Defaults to `bkdash.events` for tests of alternative topologies. */
  exchange?: string;
}

/** The `basic.return` fields the broker sends for an unroutable message. */
interface ReturnedFields {
  replyCode: number;
  replyText: string;
  exchange: string;
  routingKey: string;
}

/**
 * Reported when the broker returns an unroutable publish (the `mandatory`
 * flag). Raising instead of resolving loses nothing silently, per the
 * reliability rules of docs/design/12-events.md.
 */
export class UnroutableMessageError extends Error {
  readonly replyCode: number;
  readonly replyText: string;
  readonly exchange: string;
  readonly routingKey: string;
  readonly messageId?: string;

  constructor(returned: ReturnedFields, messageId?: string) {
    super(
      `message ${messageId ?? '(no id)'} returned by the broker: ` +
        `${returned.replyText} (${returned.replyCode}) — exchange ` +
        `"${returned.exchange}", routing key "${returned.routingKey}"`,
    );
    this.name = 'UnroutableMessageError';
    this.replyCode = returned.replyCode;
    this.replyText = returned.replyText;
    this.exchange = returned.exchange;
    this.routingKey = returned.routingKey;
    this.messageId = messageId;
  }
}

type ConfirmSettle = (err: Error | null) => void;

/**
 * Publisher on an amqplib **confirm channel** (docs/design/12-events.md and
 * 16-libs.md, contracts & messaging):
 *
 * - `publish()` resolves only after the **broker confirm** — the boolean that
 *   amqplib's `publish()` returns is back-pressure, not a confirmation, so it
 *   is deliberately ignored; the await chain self-throttles via the confirm
 *   sequence.
 * - messages are published with the `mandatory` flag; an unroutable message is
 *   **reported** to the awaiting caller: RabbitMQ sends `basic.return` on the
 *   channel *before* confirming that message, and the returned message keeps
 *   its properties, so the publisher matches returns back by `messageId`.
 * - messages are persistent with `contentType: application/json`,
 *   `timestamp` (the envelope's `occurredAt` as epoch ms), `messageId` = event
 *   id, and the `correlationId` propagated as the AMQP property
 *   (`causationId` rides along in the headers).
 * - envelopes are validated on the producer side; an invalid envelope fails
 *   the publish call rather than poisoning consumers downstream.
 */
export class EventPublisher {
  readonly exchange: string;

  private readonly channel: ConfirmChannel;
  /** Confirm settlement by `messageId` (return matching). */
  private readonly pending = new Map<string, ConfirmSettle>();
  private inflight = 0;

  constructor(options: EventPublisherOptions) {
    this.channel = options.channel;
    this.exchange = options.exchange ?? EVENTS_EXCHANGE;
    this.channel.on('return', (message) => {
      const messageId = message.properties.messageId;
      const settle =
        typeof messageId === 'string' ? this.pending.get(messageId) : undefined;
      // `basic.return` carries the Reply fields; amqplib's `MessageFields`
      // type omits them (camelCase in its 2.2 codec — verified in defs.js).
      const fields = message.fields as unknown as ReturnedFields;
      const error = new UnroutableMessageError(fields, messageId);

      if (settle !== undefined) {
        // Returned before its confirm; the later confirm callback no-ops
        // (promise semantics) and still clears the pending entry.
        settle(error);
      } else {
        // Never silently drop a returned message nobody awaits (e.g. from a
        // different publisher on the same channel).
        process.emitWarning(error, 'UnroutableMessage');
      }
    });
  }

  /** Publishes that await a broker confirm. */
  get pendingConfirms(): number {
    return this.inflight;
  }

  /**
   * Publishes the envelope to the exchange with its full event name as the
   * routing key and resolves when the broker confirms it.
   */
  async publish(envelope: EventEnvelope): Promise<void> {
    // Producer-side validation; also pins the serialized payload to exactly
    // the validated envelope.
    const valid = eventEnvelopeSchema.parse(envelope);
    const messageId = valid.id;

    await new Promise<void>((resolve, reject) => {
      const settle: ConfirmSettle = (err) => {
        if (err === null) {
          resolve();
        } else {
          reject(err);
        }
      };
      // Registered before `publish()` so a synchronous return/callback (fake
      // channels) still finds its entry.
      this.pending.set(messageId, settle);
      this.inflight++;
      this.channel.publish(
        this.exchange,
        valid.type,
        Buffer.from(JSON.stringify(valid), 'utf8'),
        {
          persistent: true,
          mandatory: true,
          contentType: 'application/json',
          timestamp: new Date(valid.occurredAt).getTime(),
          messageId,
          correlationId: valid.correlationId,
          headers:
            valid.causationId === undefined
              ? undefined
              : { causationId: valid.causationId },
        },
        (err) => {
          this.inflight--;
          this.pending.delete(messageId);
          settle(err ?? null);
        },
      );
    });
  }

  /** Resolves when every outstanding confirm has been received. */
  async flush(): Promise<void> {
    while (this.pendingConfirms > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}
