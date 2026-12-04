import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as amqp from 'amqplib';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger, type AppConfig } from '@bkdash/common';
import {
  AUTH_LOGOUT_RPC,
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_REGISTER_RPC,
  EVENTS_EXCHANGE,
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

// Relative imports on purpose: the e2e exercises the auth service's OWN
// wiring (the M0.6 pattern of record, ADR-002).
import { AppModule } from '../src/app.module.js';
import { loadAuthRuntimeConfig } from '../src/config/auth.config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { sha256 } from '../src/session/session.service.js';

/**
 * M1.5 verification (docs/tasks/m1.md) against real Postgres, Redis,
 * RabbitMQ and Mailpit:
 *
 *   auth.register → CUSTOMER in PENDING + `auth.user.registered.v1`
 *   (published through the transactional outbox, captured by a TEST-SIDE
 *   consumer on `bkdash.events`) → duplicates answer typed reasons →
 *   OTP login → refresh ROTATES (old row revoked, replacedById chain) →
 *   reusing the rotated-away token revokes the WHOLE family, audits
 *   TOKEN_REUSE_DETECTED and emits `auth.session.revoked` → logout revokes
 *   the family, emits the event once, and is idempotent.
 */

const ADMIN_EMAIL = 'admin@bkdash.local';
const ADMIN_PHONE = '+9647701234567';
const CUSTOMER_EMAIL = 'new.customer@example.com';
const CUSTOMER_PHONE = '+9647701112223';
const CUSTOMER_NAME = 'New Customer';
const REFRESH_TTL_SECONDS = 7_200;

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

/** Polls until `fn` holds (used for "nothing new arrives" too). */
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
 * ephemeral command and delivers the email through Mailpit via SMTP.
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

/** One captured event envelope (the outbox worker's published JSON). */
interface CapturedEvent {
  type: string;
  data: Record<string, unknown>;
  correlationId: string;
  actor: { userId?: string; role?: string };
}

interface Session {
  userId: string;
  sid: string;
  familyId: string;
  refreshToken: string;
  accessToken: string;
  email: string;
}

describe('auth registration, refresh rotation and logout (e2e)', () => {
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
  let eventsConnection: ChannelModel;
  let eventsChannel: amqp.Channel;
  /** Every event the capture queue received, in arrival order. */
  const captured: CapturedEvent[] = [];
  /** State carried across the ordered tests of this file. */
  const state: {
    customer: Session;
    stolen: string;
    admin?: Session;
  } = {
    customer: {} as Session,
    stolen: '',
  };
  let publicPemGlobal: string;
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
      AUTH_OTP_CODE_TTL_SECONDS: '300',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
      AUTH_OTP_MAX_ATTEMPTS: '5',
      AUTH_OTP_CODE_LENGTH: '6',
      AUTH_JWT_PRIVATE_KEY: privatePem,
      AUTH_JWT_PUBLIC_KEY: publicPem,
      AUTH_JWT_KID: 'e2e-key-1',
      AUTH_JWT_ISSUER: 'bkdash-auth',
      AUTH_REFRESH_TTL_SECONDS: String(REFRESH_TTL_SECONDS),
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

    // The TEST-SIDE event capture: a queue bound to `bkdash.events` for the
    // two M1.5 event names. The outbox worker publishes asynchronously
    // (≈1 s poll), so assertions poll with `eventually`.
    eventsConnection = await amqp.connect(rabbit.url);
    eventsConnection.on('error', () => undefined);
    eventsChannel = await eventsConnection.createChannel();
    eventsChannel.on('error', () => undefined);
    await eventsChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await eventsChannel.assertQueue('test.auth-event-capture', {
      durable: true,
      autoDelete: true,
    });
    await eventsChannel.bindQueue(
      'test.auth-event-capture',
      EVENTS_EXCHANGE,
      'auth.user.registered.v1',
    );
    await eventsChannel.bindQueue(
      'test.auth-event-capture',
      EVENTS_EXCHANGE,
      'auth.session.revoked.v1',
    );
    await eventsChannel.consume('test.auth-event-capture', (message) => {
      if (message === null) return;
      const envelope = JSON.parse(
        message.content.toString('utf8'),
      ) as CapturedEvent;
      captured.push({
        type: envelope.type,
        data: envelope.data,
        correlationId: envelope.correlationId,
        actor: envelope.actor,
      });
      void eventsChannel.ack(message);
    });
  }, 300_000);

  afterAll(async () => {
    await fakeConsumer?.stop().catch(() => undefined);
    await fakeChannel?.close().catch(() => undefined);
    await fakeConnection?.close().catch(() => undefined);
    await eventsChannel?.close().catch(() => undefined);
    await eventsConnection?.close().catch(() => undefined);
    await rpc?.stop().catch(() => undefined);
    await rpcChannel?.close().catch(() => undefined);
    await amqpConnection?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await mailpit?.stop();
    await rabbit?.stop();
    await redis?.stop();
    await postgres?.stop();
  }, 60_000);

  /** Reads the `jti` claim (= the refresh_tokens row id) out of a JWT. */
  function decodeJti(token: string): string {
    const payloadPart = token.split('.')[1]!;
    return (
      JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
        jti: string;
      }
    ).jti;
  }

  /** Logs an account in over the real OTP path and returns its session. */
  async function login(email: string): Promise<Session> {
    const requestResponse = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_OTP_REQUEST_RPC,
      { email },
    );
    expect(requestResponse).toEqual({ ok: true });

    const summary = await waitFor(async () => {
      const { messages } = await mailpitMessages(mailpit.apiUrl);
      const match = messages.find((m) =>
        m.To.some((t) => t.Address.toLowerCase() === email),
      );
      return match ?? null;
    }, `the OTP email for ${email}`);
    const detail = await mailpitDetail(mailpit.apiUrl, summary.ID);
    const code = detail.Text.match(/code is:\s*(\d{4,10})/)?.[1];
    expect(code).toBeDefined();

    const success = await rpc.request<{
      ok: boolean;
      accessToken?: string;
      refreshToken?: string;
      tokenType?: string;
      expiresInSeconds?: number;
    }>('', AUTH_OTP_VERIFY_RPC, { email, code: code! });

    expect(success.ok).toBe(true);
    expect(success.tokenType).toBe('Bearer');
    expect(success.expiresInSeconds).toBe(900);
    expect(success.refreshToken).toBeDefined();

    // The refresh token is a JWT: sub/sid/fam/jti, same signing key.
    const { payload } = await jwtVerify(
      success.refreshToken!,
      createPublicKey(publicPemGlobal),
    );
    const user = await prisma.user.findUnique({ where: { email } });

    return {
      userId: user!.id,
      sid: payload['sid'] as string,
      familyId: payload['fam'] as string,
      refreshToken: success.refreshToken!,
      accessToken: success.accessToken!,
      email,
    };
  }

  it('registers a customer in PENDING and publishes auth.user.registered through the outbox', async () => {
    const response = await rpc.request<{ ok: boolean; userId?: string }>(
      '',
      AUTH_REGISTER_RPC,
      {
        email: CUSTOMER_EMAIL,
        phone: CUSTOMER_PHONE,
        fullName: CUSTOMER_NAME,
        locale: 'en',
      },
    );

    expect(response).toMatchObject({ ok: true });
    const userId = response.userId!;
    expect(userId).toMatch(/^[0-9a-f-]{36}$/);

    // The row of record: CUSTOMER, PENDING (activated by the first OTP),
    // canonical email.
    const user = await prisma.user.findUnique({ where: { id: userId } });
    expect(user?.email).toBe('new.customer@example.com');
    expect(user?.phone).toBe(CUSTOMER_PHONE);
    expect(user?.role).toBe('CUSTOMER');
    expect(user?.status).toBe('PENDING');

    // The event arrives through the outbox (≈1 s poll), carrying the data
    // of the 12-events.md row.
    await eventually(
      async () => captured.some((e) => e.type === 'auth.user.registered.v1'),
      'the auth.user.registered event',
    );
    const event = captured.find((e) => e.type === 'auth.user.registered.v1')!;
    expect(event.data).toEqual({
      userId,
      email: 'new.customer@example.com',
      phone: CUSTOMER_PHONE,
      fullName: CUSTOMER_NAME,
    });
    expect(event.actor).toEqual({ userId });

    // The audit row of the registration.
    const audit = await prisma.authEvent.findMany({
      where: { userId },
      select: { type: true },
    });
    expect(audit.map((e) => e.type)).toEqual(['USER_REGISTERED']);
  }, 60_000);

  it('a duplicate email and a duplicate phone fail with typed reasons', async () => {
    const byEmail = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_REGISTER_RPC,
      {
        email: 'NEW.CUSTOMER@example.com', // uniqueness is case-insensitive
        phone: '+9647709998887',
        fullName: 'Impostor',
      },
    );
    expect(byEmail).toEqual({ ok: false, reason: 'duplicate_email' });

    const byPhone = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_REGISTER_RPC,
      {
        email: 'other.person@example.com',
        phone: CUSTOMER_PHONE,
        fullName: 'Impostor',
      },
    );
    expect(byPhone).toEqual({ ok: false, reason: 'duplicate_phone' });

    // Nothing was written: still exactly one registered event, two users
    // in total (the seeded admin + the customer).
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(
      captured.filter((e) => e.type === 'auth.user.registered.v1'),
    ).toHaveLength(1);
    expect(await prisma.user.count()).toBe(2);
  }, 30_000);

  it('logs the customer in over OTP: PENDING→ACTIVE and a refresh token whose jti IS the row id', async () => {
    const session = await login(CUSTOMER_EMAIL);
    state.customer = session;

    // First successful OTP activates the account (rule 6).
    const user = await prisma.user.findUnique({
      where: { id: session.userId },
      select: { status: true },
    });
    expect(user?.status).toBe('ACTIVE');

    // The claims bind to the row: jti = id, fam = family_id.
    const row = await prisma.refreshToken.findUnique({
      where: { id: decodeJti(session.refreshToken) },
    });
    expect(row).not.toBeNull();
    expect(row!.userId).toBe(session.userId);
    expect(row!.familyId).toBe(session.familyId);
    // ONLY the SHA-256 is stored — never the token itself.
    expect(row!.tokenHash).toBe(sha256(session.refreshToken));
    expect(JSON.stringify(row)).not.toContain(session.refreshToken);
    // Expiry honors the configured TTL (2 h in this run).
    const expected = Date.now() + REFRESH_TTL_SECONDS * 1000;
    expect(
      Math.abs(row!.expiresAt.getTime() - expected),
    ).toBeLessThan(30_000);

    // The access token: CUSTOMER holds no permissions.
    const { payload } = await jwtVerify(
      session.accessToken,
      createPublicKey(publicPemGlobal),
    );
    expect(payload['sub']).toBe(session.userId);
    expect(payload['role']).toBe('CUSTOMER');
    expect(payload['permissions']).toEqual([]);
    expect(payload['sid']).toBe(session.sid);
  }, 90_000);

  it('refresh rotates: a fresh pair, the old row revoked with the replacedById chain', async () => {
    const { customer } = state;
    // Keep the soon-to-be-rotated-away bytes: the reuse test replays them.
    state.stolen = customer.refreshToken;
    const oldJti = decodeJti(customer.refreshToken);

    const response = await rpc.request<{
      ok: boolean;
      reason?: string;
      accessToken?: string;
      refreshToken?: string;
      tokenType?: string;
      expiresInSeconds?: number;
    }>('', AUTH_REFRESH_RPC, { refreshToken: customer.refreshToken });

    expect(response.ok).toBe(true);
    expect(response.tokenType).toBe('Bearer');
    expect(response.refreshToken).toBeDefined();
    expect(response.refreshToken).not.toBe(customer.refreshToken);

    // The chain: old row revoked, pointing at the new row id.
    const newJti = decodeJti(response.refreshToken!);
    const oldRow = await prisma.refreshToken.findUnique({ where: { id: oldJti } });
    expect(oldRow!.revokedAt).toBeInstanceOf(Date);
    expect(oldRow!.replacedById).toBe(newJti);
    expect(oldRow!.lastUsedAt).toBeInstanceOf(Date);

    const newRow = await prisma.refreshToken.findUnique({ where: { id: newJti } });
    expect(newRow!.familyId).toBe(customer.familyId);
    expect(newRow!.revokedAt).toBeNull();
    expect(newRow!.tokenHash).toBe(sha256(response.refreshToken!));

    // Session continuity: same sid, re-resolved role/permissions.
    const { payload } = await jwtVerify(
      response.accessToken!,
      createPublicKey(publicPemGlobal),
    );
    expect(payload['sid']).toBe(customer.sid);
    expect(payload['role']).toBe('CUSTOMER');
    expect(payload['permissions']).toEqual([]);

    state.customer.refreshToken = response.refreshToken!;
    state.customer.accessToken = response.accessToken!;
    // Rotation emits NOTHING — no revoked event so far.
    expect(
      captured.filter((e) => e.type === 'auth.session.revoked.v1'),
    ).toHaveLength(0);
  }, 60_000);

  it('reusing the rotated-away token revokes the WHOLE family and emits the event', async () => {
    const { customer } = state;

    // Present the OLD (already rotated) token again — the theft scenario.
    const response = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_REFRESH_RPC,
      { refreshToken: state.stolen },
    );

    expect(response).toEqual({ ok: false, reason: 'revoked' });

    // Every family row is dead now.
    const rows = await prisma.refreshToken.findMany({
      where: { familyId: customer.familyId },
    });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }

    // TOKEN_REUSE_DETECTED audited with the family + the presented jti,
    // never the token bytes.
    const audits = await prisma.authEvent.findMany({
      where: { userId: customer.userId, type: 'TOKEN_REUSE_DETECTED' },
    });
    expect(audits).toHaveLength(1);
    const metadata = audits[0]!.metadata as { familyId?: string; jti?: string };
    expect(metadata.familyId).toBe(customer.familyId);
    expect(metadata.jti).toBe(decodeJti(state.stolen));
    expect(JSON.stringify(audits)).not.toContain(state.stolen);

    // The revoked event names the SESSION (sid), through the outbox.
    await eventually(
      async () =>
        captured.filter((e) => e.type === 'auth.session.revoked.v1').length >= 1,
      'the reuse auth.session.revoked event',
    );
    const event = captured.find((e) => e.type === 'auth.session.revoked.v1')!;
    expect(event.data).toEqual({ sid: customer.sid });
    expect(event.actor).toEqual({ userId: customer.userId });
  }, 60_000);

  it('logout revokes the family, emits the event once, and is idempotent', async () => {
    // A SECOND, independent session — the admin (avoids the OTP resend
    // cooldown on the customer's address).
    const admin = await login(ADMIN_EMAIL);
    state.admin = admin;

    // Logout revokes the WHOLE family.
    const logout = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_LOGOUT_RPC,
      { refreshToken: admin.refreshToken },
    );
    expect(logout).toEqual({ ok: true });

    const rows = await prisma.refreshToken.findMany({
      where: { familyId: admin.familyId },
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }

    // The LOGOUT audit and the revoked event (data { sid }).
    expect(
      await prisma.authEvent.count({
        where: { userId: admin.userId, type: 'LOGOUT' },
      }),
    ).toBe(1);
    await eventually(
      async () =>
        captured.some(
          (e) =>
            e.type === 'auth.session.revoked.v1' &&
            e.data['sid'] === admin.sid,
        ),
      'the logout auth.session.revoked event',
    );
    const revokedAfterLogout = captured.filter(
      (e) =>
        e.type === 'auth.session.revoked.v1' && e.data['sid'] === admin.sid,
    ).length;
    expect(revokedAfterLogout).toBe(1);

    // A SECOND logout with the same (now dead) token: idempotent — the
    // constant `{ ok: true }`, NO new event, NO new audit.
    const again = await rpc.request<{ ok: boolean }>(
      '',
      AUTH_LOGOUT_RPC,
      { refreshToken: admin.refreshToken },
    );
    expect(again).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(
      captured.filter(
        (e) =>
          e.type === 'auth.session.revoked.v1' && e.data['sid'] === admin.sid,
      ),
    ).toHaveLength(revokedAfterLogout);
    expect(
      await prisma.authEvent.count({
        where: { userId: admin.userId, type: 'LOGOUT' },
      }),
    ).toBe(1);

    // Refreshing the logged-out token: `revoked` — reuse of a revoked
    // token is theft by rule 5, so it also leaves TOKEN_REUSE_DETECTED.
    const refresh = await rpc.request<{ ok: boolean; reason?: string }>(
      '',
      AUTH_REFRESH_RPC,
      { refreshToken: admin.refreshToken },
    );
    expect(refresh).toEqual({ ok: false, reason: 'revoked' });
    expect(
      await prisma.authEvent.count({
        where: { userId: admin.userId, type: 'TOKEN_REUSE_DETECTED' },
      }),
    ).toBe(1);
  }, 120_000);

  it('left the audit trail exactly as the flows dictate', async () => {
    const customerEvents = await prisma.authEvent.findMany({
      where: { userId: state.customer.userId },
      orderBy: { createdAt: 'asc' },
      select: { type: true },
    });
    expect(customerEvents.map((e) => e.type)).toEqual([
      'USER_REGISTERED',
      'OTP_REQUESTED',
      'OTP_VERIFIED',
      'LOGIN',
      'TOKEN_REUSE_DETECTED',
    ]);

    // LOGOUT and TOKEN_REUSE_DETECTED rows carry email = NULL (userId is
    // the key on the session-lifecycle rows), so query by userId.
    const adminEvents = await prisma.authEvent.findMany({
      where: { userId: state.admin!.userId },
      orderBy: { createdAt: 'asc' },
      select: { type: true },
    });
    expect(adminEvents.map((e) => e.type)).toEqual([
      'OTP_REQUESTED',
      'OTP_VERIFIED',
      'LOGIN',
      'LOGOUT',
      'TOKEN_REUSE_DETECTED',
    ]);
  }, 30_000);
});
