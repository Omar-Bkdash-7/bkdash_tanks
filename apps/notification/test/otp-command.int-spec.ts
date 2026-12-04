import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger, type AppConfig } from '@bkdash/common';
import { parseOtpSendCommand, OTP_SEND_COMMAND } from '@bkdash/contracts';
import { publishEphemeralCommand, assertEphemeralQueue } from '@bkdash/messaging';
import {
  startMailpit,
  startPostgres,
  startRabbitMq,
  type StartedMailpit,
  type StartedPostgres,
  type StartedRabbitMq,
} from '@bkdash/testing';

// Relative imports on purpose: the M1.3 integration test exercises the
// notification service's OWN PrismaService, Mailer, consumer and AppModule
// (the M0.6 pattern of record, ADR-002).
import { AppModule } from '../src/app.module.js';
import { loadNotificationConfig } from '../src/config/notification.config.js';
import { Mailer } from '../src/mail/mailer.js';
import { NotificationService } from '../src/notification.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import type { Notification } from '../src/generated/prisma/client.js';

/**
 * M1.3 verification (docs/tasks/m1.md) against real Postgres, RabbitMQ and
 * Mailpit:
 *
 * 1. publishing the ephemeral `notification.otp.send` command by hand makes
 *    the app deliver the Arabic (RTL) OTP_LOGIN email through Mailpit;
 * 2. `notifications.params` never contains the OTP code;
 * 3. an SMTP failure marks the row FAILED and RAISES `attempts`, and a
 *    later delivery of the same source recovers the row to SENT;
 * 4. a message nobody consumes expires from its TTL queue (no DLQ,
 *    silent drop);
 * 5. the (sourceEventId, template, toAddress) dedup key skips an
 *    at-least-once redelivery, while rows without a sourceEventId are
 *    never deduplicated.
 */

const CODE = '483920';
const TTL_SECONDS = 300;

/** Polls `fn` until it returns truthy, else throws after `timeoutMs`. */
async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

interface MailpitSummary {
  ID: string;
  Subject: string;
  From: { Address: string };
  To: Array<{ Address: string }>;
}

interface MailpitDetail extends MailpitSummary {
  Text: string;
  HTML: string;
}

async function mailpitMessages(
  apiUrl: string,
): Promise<{ total: number; messages: MailpitSummary[] }> {
  const response = await fetch(`${apiUrl}/api/v1/messages`);
  return (await response.json()) as {
    total: number;
    messages: MailpitSummary[];
  };
}

async function mailpitDetail(
  apiUrl: string,
  id: string,
): Promise<MailpitDetail> {
  const response = await fetch(`${apiUrl}/api/v1/message/${id}`);
  return (await response.json()) as MailpitDetail;
}

/** Messages addressed to exactly this recipient. */
function toAddress(messages: MailpitSummary[], address: string): MailpitSummary[] {
  return messages.filter((m) =>
    m.To.some((t) => t.Address.toLowerCase() === address.toLowerCase()),
  );
}

describe('notification OTP command, full path (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let publisher: ChannelModel;
  let publishChannel: Channel;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  beforeAll(async () => {
    postgres = await startPostgres();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();

    // "A test app applies its migration": the repository's own deploy path.
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'notification'],
      {
        cwd: repoRoot,
        env: { ...process.env, NOTIFICATION_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }

    // The app boots as main.ts would: validated configs, DB + broker wired.
    const notification = loadNotificationConfig({
      NOTIFICATION_DATABASE_URL: postgres.url,
      NOTIFICATION_SMTP_HOST: mailpit.host,
      NOTIFICATION_SMTP_PORT: String(mailpit.smtpPort),
      NOTIFICATION_SMTP_FROM: 'no-reply@bkdash.local',
      NOTIFICATION_RABBITMQ_URL: rabbit.url,
    });
    const config: AppConfig = {
      port: 0,
      logLevel: 'warn',
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      factoryTimezone: 'Asia/Damascus',
      payrollOvertimeCoefficient: 1.5,
      money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
      pagination: { defaultLimit: 50, maxLimit: 200 },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger: createLogger({ level: 'warn' }),
          notification,
          rabbitUrl: notification.rabbitUrl,
        }),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);

    publisher = await amqp.connect(rabbit.url);
    // Channel/connection 'error' events are expected here (e.g. the broker
    // closing a channel on a 404 check) and must not crash the worker.
    publisher.on('error', () => undefined);
    publishChannel = await publisher.createChannel();
    publishChannel.on('error', () => undefined);
  });

  afterAll(async () => {
    await publishChannel?.close().catch(() => undefined);
    await publisher?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await mailpit?.stop();
    await rabbit?.stop();
    await postgres?.stop();
  });

  /**
   * Publishes a valid OTP command to the queue the app's consumer is
   * already serving (TTL = the code lifetime, non-persistent).
   */
  async function publishOtpCommand(input: {
    code?: string;
    toAddress: string;
    locale?: 'ar' | 'en';
    sourceEventId?: string;
    correlationId?: string;
  }): Promise<void> {
    await publishEphemeralCommand(
      publishChannel,
      OTP_SEND_COMMAND,
      parseOtpSendCommand({
        code: input.code ?? CODE,
        toAddress: input.toAddress,
        locale: input.locale ?? 'ar',
        ttlSeconds: TTL_SECONDS,
        correlationId: input.correlationId ?? randomUUID(),
        sourceEventId: input.sourceEventId,
      }),
      {
        ttlMs: TTL_SECONDS * 1000,
        messageId: randomUUID(),
        correlationId: input.correlationId ?? randomUUID(),
      },
    );
  }

  function waitForRow(input: {
    toAddress: string;
    sourceEventId?: string | null;
  }): Promise<Notification> {
    return waitFor(async () => {
      const row = await prisma.notification.findFirst({
        where: {
          template: 'OTP_LOGIN',
          toAddress: input.toAddress,
          sourceEventId: input.sourceEventId ?? undefined,
        },
      });
      // The row is created QUEUED before the send completes — settle on a
      // terminal status so callers can assert the outcome.
      return row && (row.status === 'SENT' || row.status === 'FAILED')
        ? row
        : null;
    }, `settled notifications row for ${input.toAddress}`);
  }

  it('delivers the Arabic OTP_LOGIN email through Mailpit and records a SENT row without the code', async () => {
    const sourceEventId = randomUUID();
    const correlationId = randomUUID();
    const address = `otp-${sourceEventId}@bkdash.local`;
    const before = await mailpitMessages(mailpit.apiUrl);

    await publishOtpCommand({ toAddress: address, sourceEventId, correlationId });

    const summary = await waitFor(async () => {
      const found = toAddress(
        (await mailpitMessages(mailpit.apiUrl)).messages,
        address,
      );
      return found[0];
    }, `Mailpit message to ${address}`);

    // The Arabic subject and an RTL, Arabic document with the code inside.
    expect(summary.Subject).toBe('رمز الدخول الخاص بك');
    expect(summary.From.Address).toBe('no-reply@bkdash.local');
    const detail = await mailpitDetail(mailpit.apiUrl, summary.ID);
    expect(detail.HTML).toContain('<html dir="rtl" lang="ar">');
    expect(detail.HTML).toContain(CODE);
    expect(detail.Text).toContain(CODE);
    expect(detail.Text).toContain('دقيقة');

    const row = await waitForRow({ toAddress: address, sourceEventId });
    expect(row.status).toBe('SENT');
    expect(row.attempts).toBe(1);
    expect(row.channel).toBe('EMAIL');
    expect(row.locale).toBe('ar');
    expect(row.correlationId).toBe(correlationId);
    expect(row.sourceEventId).toBe(sourceEventId);
    expect(row.providerMessageId).toBeTruthy();
    expect(row.sentAt).toBeTruthy();
    // params are code-free: the validity window only.
    expect(row.params).toEqual({ ttlMinutes: 5 });
    expect(JSON.stringify(row.params)).not.toContain(CODE);
    expect(before.total).toBeLessThan(
      (await mailpitMessages(mailpit.apiUrl)).total,
    );
  });

  it('skips an at-least-once redelivery of an already-SENT source', async () => {
    const sourceEventId = randomUUID();
    const address = `dup-${sourceEventId}@bkdash.local`;

    await publishOtpCommand({ toAddress: address, sourceEventId });
    const first = await waitForRow({ toAddress: address, sourceEventId });
    expect(first.status).toBe('SENT');

    const before = await mailpitMessages(mailpit.apiUrl);
    await publishOtpCommand({
      toAddress: address,
      sourceEventId,
      code: '111111', // a different payload, same source: still a duplicate
    });
    // No new email may arrive for the same source event.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const after = await mailpitMessages(mailpit.apiUrl);
    expect(toAddress(after.messages, address)).toHaveLength(1);
    expect(after.total).toBe(before.total);

    const row = await prisma.notification.findFirstOrThrow({
      where: { toAddress: address, sourceEventId },
    });
    expect(row.attempts).toBe(1); // untouched
    expect(row.id).toBe(first.id);
  });

  it('never deduplicates OTP sends that have no source event', async () => {
    const address = `fresh-${randomUUID()}@bkdash.local`;

    await publishOtpCommand({ toAddress: address, code: '222333' });
    await publishOtpCommand({ toAddress: address, code: '444555' });

    await waitFor(async () => {
      const rows = await prisma.notification.findMany({
        where: { toAddress: address },
      });
      return rows.length === 2 && rows.every((r) => r.status === 'SENT')
        ? rows
        : null;
    }, 'two SENT rows for one address');

    const found = toAddress(
      (await mailpitMessages(mailpit.apiUrl)).messages,
      address,
    );
    expect(found).toHaveLength(2);
  });

  it('drops an expired message silently: TTL queue with no consumer and no DLQ', async () => {
    const channel = await publisher.createChannel();
    // The DLQ check below makes the broker close this channel with a 404 —
    // an unlistened 'error' event would crash the worker.
    channel.on('error', () => undefined);
    try {
      const queue = 'notification.otp.send.ttl-check';
      await assertEphemeralQueue(channel, queue);

      await publishEphemeralCommand(
        channel,
        queue,
        { proof: 'expiry' },
        { ttlMs: 800, messageId: randomUUID() },
      );
      const live = await channel.checkQueue(queue);
      expect(live.messageCount).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const after = await channel.checkQueue(queue);
      expect(after.messageCount).toBe(0);
      // No DLQ exists for an ephemeral queue by design.
      await expect(channel.checkQueue(`${queue}.dlq`)).rejects.toThrow();
    } finally {
      // The DLQ check makes the broker close this channel (404 — there is no
      // DLQ), and an amqplib close on an already-closed channel never
      // settles, so bound it: the shared connection closes in afterAll.
      await Promise.race([
        channel.close().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
  }, 60_000);
});

describe('notification SMTP failure raises attempts (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let mailpit: StartedMailpit;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  /**
   * A TCP port where nothing listens — connect is refused instantly. This
   * deliberately does NOT bind an ephemeral port and close it: on hosts
   * where Docker Desktop proxies published ports, another process may
   * connect to a freshly-bound ephemeral port and make `server.close()`
   * wait forever on that connection.
   */
  async function deadPort(): Promise<number> {
    const candidates = [1, 65_534, 65_533, 65_532];
    for (const port of candidates) {
      const refused = await new Promise<boolean>((resolve) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(false);
        }, 2_000);
        socket.once('error', () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(true);
        });
        socket.once('connect', () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(false);
        });
      });
      if (refused) return port;
    }
    throw new Error('no dead TCP port found among 1, 65534-65532');
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    mailpit = await startMailpit();
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'notification'],
      {
        cwd: repoRoot,
        env: { ...process.env, NOTIFICATION_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [
        // The app's own PrismaModule, pointed at the container database.
        PrismaModule.forRoot({ url: postgres.url }),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await mailpit?.stop();
    await postgres?.stop();
  });

  it('records FAILED with a raised attempt counter, then recovers on the next delivery', async () => {
    const sourceEventId = randomUUID();
    const address = `smtp-${sourceEventId}@bkdash.local`;
    const logger = createLogger({ level: 'warn' });

    // First attempt: SMTP is down.
    const deadMailer = new Mailer({
      host: '127.0.0.1',
      port: await deadPort(),
      from: 'no-reply@bkdash.local',
    });
    const service = new NotificationService(prisma, deadMailer, logger);

    await expect(
      service.deliverOtpLogin({
        code: CODE,
        toAddress: address,
        locale: 'ar',
        ttlSeconds: TTL_SECONDS,
        correlationId: randomUUID(),
        sourceEventId,
      }),
    ).rejects.toThrow();

    const failed = await prisma.notification.findFirstOrThrow({
      where: { toAddress: address, sourceEventId },
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.attempts).toBe(1);
    expect(failed.lastError).toBeTruthy();
    expect(failed.sentAt).toBeNull();
    // The failed row still never persisted the code.
    expect(JSON.stringify(failed.params)).not.toContain(CODE);

    // Redelivery of the same source while SMTP is still down: attempts rise.
    await expect(
      service.deliverOtpLogin({
        code: CODE,
        toAddress: address,
        locale: 'ar',
        ttlSeconds: TTL_SECONDS,
        correlationId: randomUUID(),
        sourceEventId,
      }),
    ).rejects.toThrow();
    const failedAgain = await prisma.notification.findFirstOrThrow({
      where: { toAddress: address, sourceEventId },
    });
    expect(failedAgain.id).toBe(failed.id);
    expect(failedAgain.attempts).toBe(2);

    // SMTP recovers (Mailpit) — the same source row completes to SENT.
    const goodMailer = new Mailer({
      host: mailpit.host,
      port: mailpit.smtpPort,
      from: 'no-reply@bkdash.local',
    });
    const recovered = new NotificationService(prisma, goodMailer, logger);
    await recovered.deliverOtpLogin({
      code: CODE,
      toAddress: address,
      locale: 'ar',
      ttlSeconds: TTL_SECONDS,
      correlationId: randomUUID(),
      sourceEventId,
    });

    const sent = await prisma.notification.findFirstOrThrow({
      where: { toAddress: address, sourceEventId },
    });
    expect(sent.id).toBe(failed.id); // one row for the whole story
    expect(sent.attempts).toBe(3);
    expect(sent.status).toBe('SENT');
    expect(sent.lastError).toBeNull();
    expect(sent.providerMessageId).toBeTruthy();
    expect(sent.sentAt).toBeTruthy();
  });
});
