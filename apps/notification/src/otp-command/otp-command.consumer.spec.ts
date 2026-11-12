import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Channel, ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import { OTP_SEND_COMMAND } from '@bkdash/contracts';
import { NotificationService } from '../notification.service.js';
import { OtpSendCommandConsumer } from './otp-command.consumer.js';

const CODE = '483920';

const validCommand = {
  code: CODE,
  toAddress: 'user@example.com',
  locale: 'ar',
  ttlSeconds: 300,
  correlationId: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d90',
};

function makeLogger(): Logger & {
  lines: Array<{ level: string; obj: object; msg: string }>;
} {
  const lines: Array<{ level: string; obj: object; msg: string }> = [];
  const push =
    (level: string) =>
    (obj: object, msg?: string): unknown => {
      lines.push({ level, obj, msg: msg ?? '' });
      return obj;
    };
  return {
    lines,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  } as unknown as Logger & {
    lines: Array<{ level: string; obj: object; msg: string }>;
  };
}

describe('OtpSendCommandConsumer', () => {
  let channel: Channel;
  let notifications: { deliverOtpLogin: ReturnType<typeof vi.fn> };
  let logger: ReturnType<typeof makeLogger>;
  let consumer: OtpSendCommandConsumer;

  beforeEach(() => {
    channel = {
      assertQueue: vi.fn().mockResolvedValue({ queue: 'q' }),
      prefetch: vi.fn().mockResolvedValue(undefined),
      consume: vi.fn().mockResolvedValue({ consumerTag: 'tag' } as never),
      cancel: vi.fn().mockResolvedValue(undefined),
      ack: vi.fn(),
      nack: vi.fn(),
    } as unknown as Channel;
    notifications = { deliverOtpLogin: vi.fn().mockResolvedValue(undefined) };
    logger = makeLogger();
    consumer = new OtpSendCommandConsumer(
      channel,
      OTP_SEND_COMMAND,
      notifications as unknown as NotificationService,
      logger,
    );
  });

  function process(content: string, messageId = 'm-1'): Promise<void> {
    const message = {
      content: Buffer.from(content, 'utf8'),
      properties: { messageId, correlationId: validCommand.correlationId },
      fields: {},
    } as unknown as ConsumeMessage;
    return (
      consumer as unknown as { processMessage(m: ConsumeMessage): Promise<void> }
    ).processMessage(message);
  }

  it('parses and forwards a valid command to the service', async () => {
    await process(JSON.stringify(validCommand));

    expect(notifications.deliverOtpLogin).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: CODE,
        locale: 'ar',
        ttlSeconds: 300,
        correlationId: validCommand.correlationId,
      }),
    );
    expect(channel.ack).toHaveBeenCalledTimes(1);
  });

  it('drops a poison payload: ack, no nack, no DLQ, redacted error log', async () => {
    await process('{"code": "483920", "toAddress": "user@ex'); // truncated JSON

    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
    expect(notifications.deliverOtpLogin).not.toHaveBeenCalled();
    // The raw content snippet must not leak into the log.
    const line = JSON.stringify(logger.lines);
    expect(line).not.toContain(CODE);
    expect(line).not.toContain('user@ex');
    expect(
      logger.lines.some((l) => l.msg === 'notification.otp.send.dropped'),
    ).toBe(true);
  });

  it('drops a schema-valid-JSON but invalid command without echoing the code', async () => {
    // JSON parses, zod rejects — and zod issue text may embed input values,
    // so only issue codes/paths are logged.
    await process(JSON.stringify({ ...validCommand, code: 'abc', toAddress: 'nope' }));

    expect(channel.ack).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(logger.lines);
    expect(line).not.toContain(CODE);
    expect(line).not.toContain('abc');
    expect(line).not.toContain('nope');
    expect(line).toContain('invalid notification.otp.send command');
  });

  it('drops a handler failure the same way (no retry for the OTP command)', async () => {
    notifications.deliverOtpLogin = vi
      .fn()
      .mockRejectedValue(new Error('SMTP dead'));

    await process(JSON.stringify(validCommand));

    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
    const line = JSON.stringify(logger.lines);
    expect(line).toContain('SMTP dead');
    // No code in handler-failure logs either.
    expect(line).not.toContain(CODE);
    expect(line).not.toContain('user@example.com');
  });

  it('redacts the correlation id of the dropped message for tracing', async () => {
    await process('broken json', 'm-42');

    const dropped = logger.lines.find(
      (l) => l.msg === 'notification.otp.send.dropped',
    );
    expect(dropped?.obj).toMatchObject({
      correlationId: validCommand.correlationId,
      messageId: 'm-42',
      queue: OTP_SEND_COMMAND,
    });
  });
});
