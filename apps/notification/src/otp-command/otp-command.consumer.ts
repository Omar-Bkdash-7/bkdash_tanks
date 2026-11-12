import type { Channel } from 'amqplib';
import {
  OTP_SEND_COMMAND,
  otpSendCommandSchema,
  type OtpSendCommand,
} from '@bkdash/contracts';
import type { EphemeralProcessingErrorContext } from '@bkdash/messaging';
import { EphemeralCommandConsumer } from '@bkdash/messaging';
import type { Logger } from 'pino';
import type { NotificationService } from '../notification.service.js';

/**
 * The consumer of the catalog's one ephemeral command
 * (`notification.otp.send`, docs/design/12-events.md last paragraph):
 *
 * - the queue IS the command name (default exchange, routing key = queue);
 * - a parse or handler failure is acked and dropped — no DLQ, no retry;
 *   the notifications row keeps status FAILED for review;
 * - log lines carry the correlation id, never the payload: the command
 *   contains the plaintext code, and 11-notification.md forbids logging it
 *   (the zod issue text may embed input values, so parse failures are
 *   summarized as issue codes and paths only).
 */
export class OtpSendCommandConsumer extends EphemeralCommandConsumer<OtpSendCommand> {
  constructor(
    channel: Channel,
    queue: string,
    private readonly notifications: NotificationService,
    private readonly logger?: Logger,
  ) {
    super(channel, queue);
  }

  protected parse(content: string): OtpSendCommand {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      // JSON.parse errors echo a snippet of the input — never rethrow them.
      throw new Error('invalid JSON payload');
    }
    const result = otpSendCommandSchema.safeParse(value);
    if (!result.success) {
      const summary = result.error.issues
        .map((issue) => `${issue.code}:${issue.path.join('.') || '(root)'}`)
        .join(', ');
      throw new Error(`invalid notification.otp.send command (${summary})`);
    }
    return result.data;
  }

  protected async handle(command: OtpSendCommand): Promise<void> {
    await this.notifications.deliverOtpLogin({
      code: command.code,
      toAddress: command.toAddress,
      locale: command.locale,
      ttlSeconds: command.ttlSeconds,
      correlationId: command.correlationId,
      sourceEventId: command.sourceEventId,
    });
  }

  protected onProcessingError(context: EphemeralProcessingErrorContext): void {
    this.logger?.error(
      {
        correlationId: context.correlationId,
        messageId: context.messageId,
        queue: context.queue,
        parseError: context.parseErrorMessage,
        handlerError: context.handlerErrorMessage,
      },
      'notification.otp.send.dropped',
    );
  }
}

/** The queue name of the OTP command (default exchange, see class doc). */
export const OTP_SEND_QUEUE = OTP_SEND_COMMAND;
