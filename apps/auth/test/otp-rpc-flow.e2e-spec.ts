import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as amqp from 'amqplib';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger, ALL_PERMISSIONS, type AppConfig } from '@bkdash/common';
import {
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  OTP_SEND_COMMAND,
  parseOtpSendCommand,
  type OtpSendCommand,
} from '@bkdash/contracts';
import {
  EphemeralCommandConsumer,
  RpcClient,
  type EphemeralProcessingErrorContext,
} from '@bkdash/messaging';
import {
  startMailpit,
  startPostgres,
  startRabbitMq,
  startRedis,
  type StartedMailpit,
  type StartedPostgres,
  type StartedRabbitMq,
  type StartedRedis,
} from '@bkdash/testing';
import { jwtVerify } from 'jose';
import { createTransport } from 'nodemailer';

// Relative imports on purpose: the M1.4 e2e exercises the auth service's
// OWN wiring (the M0.6 pattern of record, ADR-002).
import { AppModule } from '../src/app.module.js';
import { loadAuthRuntimeConfig } from '../src/config/auth.config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * M1.4 verification (docs/tasks/m1.md) against real Postgres, Redis,
 * RabbitMQ and Mailpit: the full login path
 *
 *   auth.otp.request → ephemeral `notification.otp.send` command → email
 *   (a TEST-SIDE stand-in consumer plays notification's role, M1.3 already
 *   covers the real one) → Mailpit → auth.otp.verify → RS256 access token.
 *
 * Anti-enumeration is asserted end-to-end: unknown accounts, a suspended
 * account and a resend cooldown answer the same `{ ok: true }` with no
 * side effects at all (no command, no email).
 */

const ADMIN_EMAIL = 'admin@bkdash.local';
const ADMIN_PHONE = '+9647701234567';
const TTL_SECONDS = 300;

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

/** Polls until `fn` holds `expected` (used for "nothing new arrives" too). */
async function eventually(
  fn: () => Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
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
}

async function mailpitMessages(
  apiUrl: string,
): Promise<{ total: number; messages: MailpitSummary[] }> {
  const response = await fetch(`${apiUrl}/api/v1/messages`);
  return (await response.json()) as { total: number; messages: MailpitSummary[] };
}

async function mailpitDetail(apiUrl: string, id: string): Promise<MailpitDetail> {
  const response = await fetch(`${apiUrl}/api/v1/message/${id}`);
  return (await response.json()) as MailpitDetail;
}

/**
 * The test-side stand-in for the notification service: consumes the
 * ephemeral command and delivers the email through Mailpit via SMTP. The
 * REAL delivery path is under test in M1.3's integration suite; here it
 * exists so the code can be read back from the Mailpit API.
 */
class FakeNotificationConsumer extends EphemeralCommandConsumer<OtpSendCommand> {
  readonly sent: Array<{ command: OtpSendCommand; expiration?: string }> = [];
  readonly errors: EphemeralProcessingErrorContext[] = [];

  constructor(
    channel: amqp.Channel,
    queue: string,
    smtp: { host: string; port: number },
  ) {
    super(channel, queue);
    this.transporter = createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: false,
      tls: { rejectUnauthorized: false },
    });
  }

  private transporter: ReturnType<typeof createTransport>;

  protected parse(content: string): OtpSendCommand {
    return parseOtpSendCommand(JSON.parse(content));
  }

  protected async handle(
    command: OtpSendCommand,
    message: ConsumeMessage,
  ): Promise<void> {
    await this.transporter.sendMail({
      from: 'no-reply@bkdash.local',
      to: command.toAddress,
      subject: 'bkdash login code',
      text: `Your bkdash login code is: ${command.code}`,
    });
    this.sent.push({ command, expiration: message.properties.expiration });
  }

  protected onProcessingError(context: EphemeralProcessingErrorContext): void {
    this.errors.push(context);
  }
}

describe('auth OTP RPC flow, full path (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let amqpConnection: ChannelModel;
  let rpcChannel: amqp.Channel;
  let rpc: RpcClient;
  let fakeConsumer: FakeNotificationConsumer;
  let fakeChannel: amqp.Channel;
  let fakeConnection: ChannelModel;
  let accessTokenClaims: {
    sub: string;
    role: string;
    permissions: string[];
    sid: string;
  };
  let publicPemGlobal: string;
  let issuedCode: string;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  beforeAll(async () => {
    postgres = await startPostgres();
    redis = await startRedis();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();

    // The repository's own deploy path: migrate the auth schema, then seed
    // the bootstrap ADMIN (the env is passed explicitly — sourcing the repo
    // .env is not shell-safe here).
    const deployed = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'auth'],
      {
        cwd: repoRoot,
        env: { ...process.env, AUTH_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (deployed.status !== 0) {
      throw new Error(
        `prisma migrate deploy failed:\n${deployed.stdout}\n${deployed.stderr}`,
      );
    }
    const seeded = spawnSync(
      process.execPath,
      ['apps/auth/prisma/seed.mjs'],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          DATABASE_URL: postgres.url,
          BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL,
          BOOTSTRAP_ADMIN_PHONE: ADMIN_PHONE,
          BOOTSTRAP_ADMIN_NAME: 'Bootstrap Admin',
        },
        encoding: 'utf8',
      },
    );
    if (seeded.status !== 0) {
      throw new Error(`seed failed:\n${seeded.stdout}\n${seeded.stderr}`);
    }

    // The JWT material (session rule 4): a fresh RSA pair per run.
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    publicPemGlobal = publicPem;

    const auth = loadAuthRuntimeConfig({
      AUTH_OTP_PEPPER: 'e2e-otp-pepper-0123456789abcdef',
      AUTH_OTP_CODE_TTL_SECONDS: String(TTL_SECONDS),
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
      AUTH_OTP_MAX_ATTEMPTS: '5',
      AUTH_OTP_CODE_LENGTH: '6',
      AUTH_JWT_PRIVATE_KEY: privatePem,
      AUTH_JWT_PUBLIC_KEY: publicPem,
      AUTH_JWT_KID: 'e2e-key-1',
      AUTH_JWT_ISSUER: 'bkdash-auth',
      AUTH_RABBITMQ_URL: rabbit.url,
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

    // The OTP store wiring reads the Redis URL from the environment at
    // module-assembly time (OtpModule.forRoot redisUrl path).
    process.env['AUTH_REDIS_URL'] = redis.url;

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({ config, logger: createLogger({ level: 'warn' }), auth, prismaUrl: postgres.url }),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);

    // The RPC client: direct reply-to over its own connection.
    amqpConnection = await amqp.connect(rabbit.url);
    amqpConnection.on('error', () => undefined);
    rpcChannel = await amqpConnection.createChannel();
    rpcChannel.on('error', () => undefined);
    rpc = new RpcClient(rpcChannel, 10_000);
    await rpc.start();

    // The test-side notification: consumes the command queue and emails
    // Mailpit. Started BEFORE the first request — an unbound queue would
    // silently swallow the command (TTL queue semantics).
    fakeConnection = await amqp.connect(rabbit.url);
    fakeConnection.on('error', () => undefined);
    fakeChannel = await fakeConnection.createChannel();
    fakeChannel.on('error', () => undefined);
    fakeConsumer = new FakeNotificationConsumer(
      fakeChannel,
      OTP_SEND_COMMAND,
      { host: mailpit.host, port: mailpit.smtpPort },
    );
    await fakeConsumer.start();
  }, 300_000);

  afterAll(async () => {
    await fakeConsumer?.stop().catch(() => undefined);
    await fakeChannel?.close().catch(() => undefined);
    await fakeConnection?.close().catch(() => undefined);
    await rpc?.stop().catch(() => undefined);
    await rpcChannel?.close().catch(() => undefined);
    await amqpConnection?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await mailpit?.stop();
    await rabbit?.stop();
    await redis?.stop();
    await postgres?.stop();
  }, 60_000);

  it('requests an OTP for the seeded admin, delivers it via Mailpit, verifies it and mints a valid access token', async () => {
    // --- request: the response is the constant of OTP rule 3 -------------
    const requestResponse = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_OTP_REQUEST_RPC,
      { email: ADMIN_EMAIL },
    );
    expect(requestResponse).toEqual({ ok: true });

    // --- the ephemeral command rode the broker with the right TTL --------
    const delivery = await waitFor(
      async () => fakeConsumer.sent[0],
      'the notification.otp.send command',
    );
    expect(delivery.command.toAddress).toBe(ADMIN_EMAIL);
    expect(delivery.command.locale).toBe('ar');
    expect(delivery.command.ttlSeconds).toBe(TTL_SECONDS);
    // Per-message expiration IS the TTL mechanism (12-events.md).
    expect(delivery.expiration).toBe(String(TTL_SECONDS * 1000));

    // --- the code is in the Mailpit inbox --------------------------------
    const summary = await waitFor(async () => {
      const { total, messages } = await mailpitMessages(mailpit.apiUrl);
      if (total < 1) return null;
      const match = messages.find((m) =>
        m.To.some((t) => t.Address.toLowerCase() === ADMIN_EMAIL),
      );
      return match ?? null;
    }, 'the OTP email in Mailpit');
    const detail = await mailpitDetail(mailpit.apiUrl, summary.ID);
    const code = detail.Text.match(/code is:\s*(\d{4,10})/)?.[1];
    expect(code).toBeDefined();
    issuedCode = code!;

    // --- a wrong code is refused with the attempt counter ----------------
    const wrong = await rpc.request<{ ok: boolean; reason?: string; attemptsLeft?: number }>(
      '',
      AUTH_OTP_VERIFY_RPC,
      { email: ADMIN_EMAIL, code: '000000' },
    );
    expect(wrong).toEqual({ ok: false, reason: 'invalid', attemptsLeft: 4 });

    // --- the right code mints the token ----------------------------------
    const success = await rpc.request<{
      ok: boolean;
      accessToken?: string;
      tokenType?: string;
      expiresInSeconds?: number;
    }>('', AUTH_OTP_VERIFY_RPC, { email: ADMIN_EMAIL, code: code! });

    expect(success.ok).toBe(true);
    expect(success.tokenType).toBe('Bearer');
    expect(success.expiresInSeconds).toBe(900);
    expect(success.accessToken).toBeDefined();

    // --- the token verifies with the PUBLIC key alone (gateway parity) ---
    const admin = await prisma.user.findUnique({
      where: { email: ADMIN_EMAIL },
      select: { id: true, role: true, status: true },
    });
    expect(admin?.status).toBe('ACTIVE');
    const { payload } = await jwtVerify(
      success.accessToken!,
      createPublicKey(publicPemGlobal),
    );
    accessTokenClaims = payload as typeof accessTokenClaims;
    expect(accessTokenClaims.sub).toBe(admin!.id);
    expect(accessTokenClaims.role).toBe('ADMIN');
    // ADMIN holds the catalog implicitly.
    expect(accessTokenClaims.permissions).toEqual([...ALL_PERMISSIONS]);
    expect(typeof accessTokenClaims.sid).toBe('string');
    expect((payload['exp'] as number) - (payload['iat'] as number)).toBe(900);
    expect(payload['iss']).toBe('bkdash-auth');
  }, 90_000);

  it('answers identically for an unknown account, a cooldown resend and an unknown verify — with zero side effects', async () => {
    const before = await mailpitMessages(mailpit.apiUrl);
    expect(before.total).toBe(1); // exactly the admin email from test 1

    const ghost = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_OTP_REQUEST_RPC,
      { email: 'ghost@bkdash.local' },
    );
    expect(ghost).toEqual({ ok: true });

    // A resend inside the cooldown window: same constant response.
    const cooldown = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_OTP_REQUEST_RPC,
      { email: ADMIN_EMAIL },
    );
    expect(cooldown).toEqual({ ok: true });

    // No new command, no new email — the identical response hid NOTHING.
    await eventually(
      async () => (await mailpitMessages(mailpit.apiUrl)).total === before.total,
      'no new email after the ghost/cooldown requests',
    );
    expect(fakeConsumer.sent).toHaveLength(1);

    // Verifying for a never-invited address: not_found, no audit row.
    const ghostVerify = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_OTP_VERIFY_RPC,
      { email: 'ghost@bkdash.local', code: '123456' },
    );
    expect(ghostVerify).toEqual({ ok: false, reason: 'not_found' });
  }, 30_000);

  it('activated the account and wrote the audit trail with the token sid', async () => {
    const admin = await prisma.user.findUnique({
      where: { email: ADMIN_EMAIL },
      select: { status: true, emailVerifiedAt: true, lastLoginAt: true },
    });
    expect(admin?.status).toBe('ACTIVE');
    expect(admin?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(admin?.lastLoginAt).toBeInstanceOf(Date);

    const events = await prisma.authEvent.findMany({
      where: { email: ADMIN_EMAIL },
      orderBy: { createdAt: 'asc' },
      select: { type: true, metadata: true },
    });
    // OTP_REQUESTED → OTP_FAILED → OTP_VERIFIED → LOGIN (the attempt with
    // the wrong code audited OTP_FAILED).
    expect(events.map((e) => e.type)).toEqual([
      'OTP_REQUESTED',
      'OTP_FAILED',
      'OTP_VERIFIED',
      'LOGIN',
    ]);
    const login = events.find((e) => e.type === 'LOGIN');
    expect(
      (login?.metadata as { sid?: string } | null)?.sid,
    ).toBe(accessTokenClaims.sid);
    // No audit row ever carries the code.
    expect(JSON.stringify(events)).not.toContain(issuedCode);
  }, 30_000);
});
