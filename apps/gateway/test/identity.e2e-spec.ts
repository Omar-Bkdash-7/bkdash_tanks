import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as amqp from 'amqplib';
import type { ChannelModel } from 'amqplib';
import { createTransport } from 'nodemailer';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import {
  OTP_SEND_COMMAND,
  parseOtpSendCommand,
  type OtpSendCommand,
} from '@bkdash/contracts';
import {
  EphemeralCommandConsumer,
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

// Relative imports on purpose: the e2e exercises the gateway's OWN wiring
// against the real auth service (the M0.6 pattern of record, ADR-002).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as AuthModule } from '../../auth/src/app.module.js';
import { loadAuthRuntimeConfig } from '../../auth/src/config/auth.config.js';

/**
 * M1.9 verification (docs/tasks/m1.md): the full identity flow over REAL
 * HTTP, with the real auth service behind RabbitMQ and the real
 * infrastructure behind it:
 *
 *   register → OTP request → the code is read from Mailpit → verify → /me
 *   → refresh → logout → the same refresh token fails.
 *
 * Plus the surface the task names beyond the login: `/me` refuses an
 * anonymous caller, a CUSTOMER token gets 403 on the ADMIN routes, and an
 * ADMIN exercises the user-management proxies against the same database.
 *
 * Nothing is faked except the notification service's last hop: the test
 * consumes the ephemeral `notification.otp.send` command and delivers it to
 * Mailpit over SMTP — exactly the stand-in the M1.5/M1.6 auth e2e uses,
 * because M1.3's real consumer is not part of this flow's subject.
 */

const ADMIN_EMAIL = 'admin@bkdash.local';
const ADMIN_PHONE = '+9647701234567';
const CUSTOMER_EMAIL = 'new.customer@example.com';
const CUSTOMER_PHONE = '+9647701112223';
const CUSTOMER_NAME = 'New Customer';
const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';

const config: AppConfig = {
  port: 0,
  logLevel: 'silent',
  baseCurrency: 'SYP',
  secondaryCurrency: 'USD',
  factoryTimezone: 'Asia/Damascus',
  payrollOvertimeCoefficient: 1.5,
};

interface MailpitSummary {
  ID: string;
  To: Array<{ Address: string }>;
}

/** Polls Mailpit for the newest message to `email` and extracts the code. */
async function waitForCode(
  apiUrl: string,
  email: string,
  timeoutMs = 20_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const listing = (await (
      await fetch(`${apiUrl}/api/v1/messages`)
    ).json()) as { messages: MailpitSummary[] };
    const match = listing.messages.find((message) =>
      message.To.some((to) => to.Address.toLowerCase() === email),
    );
    if (match) {
      const detail = (await (
        await fetch(`${apiUrl}/api/v1/message/${match.ID}`)
      ).json()) as { Text: string };
      const code = detail.Text.match(/code is:\s*(\d{4,10})/)?.[1];
      if (code) return code;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for the OTP email of ${email}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * The test-side stand-in for the notification service: consumes the
 * ephemeral command and delivers the email through Mailpit via SMTP.
 */
class FakeNotificationConsumer extends EphemeralCommandConsumer<OtpSendCommand> {
  readonly sent: OtpSendCommand[] = [];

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

  protected async handle(command: OtpSendCommand): Promise<void> {
    await this.transporter.sendMail({
      from: 'no-reply@bkdash.local',
      to: command.toAddress,
      subject: 'bkdash login code',
      text: `Your bkdash login code is: ${command.code}`,
    });
    this.sent.push(command);
  }

  protected onProcessingError(_context: EphemeralProcessingErrorContext): void {
    // The OTP path must never fail here; a failure is visible in Mailpit.
  }
}

describe('gateway identity routes (e2e — auth behind RabbitMQ, Mailpit for the code)', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let rabbit: StartedRabbitMq;
  let mailpit: StartedMailpit;
  let authApp: INestApplication;
  let gateway: INestApplication<App>;
  let fakeConnection: ChannelModel;
  let fakeChannel: amqp.Channel;
  let fakeConsumer: FakeNotificationConsumer;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  /** State carried across the ordered tests of this file. */
  const state: {
    customerId: string;
    accessToken: string;
    refreshToken: string;
    code: string;
  } = { customerId: '', accessToken: '', refreshToken: '', code: '' };

  /** A supertest agent created immediately before dispatch (the known gotcha). */
  const http = () => request(gateway.getHttpServer());

  beforeAll(async () => {
    postgres = await startPostgres();
    redis = await startRedis();
    rabbit = await startRabbitMq();
    mailpit = await startMailpit();

    // The repository's own deploy path: migrate the auth schema, seed the
    // bootstrap ADMIN (the env is passed explicitly — sourcing the repo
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
    const seeded = spawnSync(process.execPath, ['apps/auth/prisma/seed.mjs'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: postgres.url,
        BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL,
        BOOTSTRAP_ADMIN_PHONE: ADMIN_PHONE,
        BOOTSTRAP_ADMIN_NAME: 'Bootstrap Admin',
      },
      encoding: 'utf8',
    });
    if (seeded.status !== 0) {
      throw new Error(`seed failed:\n${seeded.stdout}\n${seeded.stderr}`);
    }

    // One RSA pair for both apps: auth signs, the gateway holds the public
    // half only (docs/design/04-auth.md session rule 4).
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const privatePem = privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const publicPem = publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();

    const logger = createLogger({ level: 'silent' });

    // ── The auth service ─────────────────────────────────────────────────
    process.env['AUTH_REDIS_URL'] = redis.url;
    const auth = loadAuthRuntimeConfig({
      AUTH_OTP_PEPPER: 'e2e-otp-pepper-0123456789abcdef',
      AUTH_OTP_CODE_TTL_SECONDS: '300',
      AUTH_OTP_RESEND_INTERVAL_SECONDS: '60',
      AUTH_OTP_MAX_ATTEMPTS: '5',
      AUTH_OTP_CODE_LENGTH: '6',
      AUTH_JWT_PRIVATE_KEY: privatePem,
      AUTH_JWT_PUBLIC_KEY: publicPem,
      AUTH_JWT_KID: KID,
      AUTH_JWT_ISSUER: ISSUER,
      AUTH_RABBITMQ_URL: rabbit.url,
    });
    const authModule = await Test.createTestingModule({
      imports: [
        AuthModule.forRoot({
          config,
          logger,
          auth,
          prismaUrl: postgres.url,
        }),
      ],
    }).compile();
    authApp = authModule.createNestApplication();
    await authApp.init();

    // The notification stand-in, started BEFORE the first request: an
    // unbound ephemeral queue would silently swallow the command.
    fakeConnection = await amqp.connect(rabbit.url);
    fakeConnection.on('error', () => undefined);
    fakeChannel = await fakeConnection.createChannel();
    fakeChannel.on('error', () => undefined);
    fakeConsumer = new FakeNotificationConsumer(fakeChannel, OTP_SEND_COMMAND, {
      host: mailpit.host,
      port: mailpit.smtpPort,
    });
    await fakeConsumer.start();

    // ── The gateway ──────────────────────────────────────────────────────
    process.env['GATEWAY_REDIS_URL'] = redis.url;
    const gatewayAuth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicPem,
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
    });
    const gatewayModule = await Test.createTestingModule({
      imports: [
        GatewayModule.forRoot({
          config,
          logger,
          auth: gatewayAuth,
          runtime: loadGatewayRuntimeConfig({
            GATEWAY_RABBITMQ_URL: rabbit.url,
            GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '900',
            // The flow below is ~15 requests; the limits are not its subject.
            GATEWAY_RATE_LIMIT_IP: '500',
            GATEWAY_RATE_LIMIT_USER: '500',
            GATEWAY_RATE_LIMIT_OTP: '100',
          }),
        }),
      ],
    }).compile();
    gateway = gatewayModule.createNestApplication();
    // The production error envelope (the same wiring as main.ts).
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, gatewayAuth.cors);
    await gateway.init();
  }, 300_000);

  afterAll(async () => {
    delete process.env['AUTH_REDIS_URL'];
    delete process.env['GATEWAY_REDIS_URL'];
    await gateway?.close().catch(() => undefined);
    await fakeConsumer?.stop().catch(() => undefined);
    await fakeChannel?.close().catch(() => undefined);
    await fakeConnection?.close().catch(() => undefined);
    await authApp?.close().catch(() => undefined);
    await mailpit?.stop();
    await rabbit?.stop();
    await redis?.stop();
    await postgres?.stop();
  }, 120_000);

  it('registers a CUSTOMER over HTTP and answers a duplicate email with 409', async () => {
    const created = await http()
      .post('/v1/auth/register')
      .send({
        email: CUSTOMER_EMAIL,
        phone: CUSTOMER_PHONE,
        fullName: CUSTOMER_NAME,
        locale: 'en',
      })
      .expect(201);
    expect(created.body.userId).toMatch(/^[0-9a-f-]{36}$/);
    state.customerId = created.body.userId as string;

    const duplicate = await http()
      .post('/v1/auth/register')
      .send({
        email: CUSTOMER_EMAIL.toUpperCase(), // uniqueness is case-insensitive
        phone: '+9647709998887',
        fullName: 'Impostor',
      })
      .expect(409);
    expect(duplicate.body).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'duplicate_email' },
    });
  }, 60_000);

  it('requests a login code and Mailpit carries exactly that code', async () => {
    const requested = await http()
      .post('/v1/auth/otp/request')
      .send({ email: CUSTOMER_EMAIL })
      .expect(202);
    expect(requested.body).toEqual({ ok: true });

    state.code = await waitForCode(mailpit.apiUrl, CUSTOMER_EMAIL);
    expect(state.code).toMatch(/^\d{6}$/);
    // The code rode the ephemeral command, never a database row.
    expect(fakeConsumer.sent.map((command) => command.toAddress)).toContain(
      CUSTOMER_EMAIL,
    );
  }, 90_000);

  it('verifies the code, then /me answers the claims the guard verified locally', async () => {
    const verified = await http()
      .post('/v1/auth/otp/verify')
      .send({ email: CUSTOMER_EMAIL, code: state.code })
      .expect(200);
    expect(verified.body).toMatchObject({
      tokenType: 'Bearer',
      expiresInSeconds: 900,
    });
    expect(verified.body.accessToken).toEqual(expect.any(String));
    expect(verified.body.refreshToken).toEqual(expect.any(String));
    state.accessToken = verified.body.accessToken as string;
    state.refreshToken = verified.body.refreshToken as string;

    const me = await http()
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${state.accessToken}`)
      .expect(200);
    expect(me.body).toMatchObject({
      sub: state.customerId,
      role: 'CUSTOMER',
      permissions: [],
    });
    expect(me.body.sid).toMatch(/^[0-9a-f-]{36}$/);
  }, 90_000);

  it('/me refuses an anonymous caller, and the OTP request reveals nothing for an unknown account', async () => {
    const unauthenticated = await http().get('/v1/auth/me').expect(401);
    expect(unauthenticated.body).toMatchObject({ code: 'UNAUTHORIZED' });

    const unknown = await http()
      .post('/v1/auth/otp/request')
      .send({ email: 'nobody@example.com' })
      .expect(202);
    expect(unknown.body).toEqual({ ok: true });
  }, 60_000);

  it('a CUSTOMER token is refused by the ADMIN surface with 403', async () => {
    const refused = await http()
      .get('/v1/users')
      .set('Authorization', `Bearer ${state.accessToken}`)
      .expect(403);
    expect(refused.body).toMatchObject({ code: 'FORBIDDEN' });
  }, 60_000);

  it('refresh rotates the pair: the new access token works and the old refresh token dies', async () => {
    const rotated = await http()
      .post('/v1/auth/refresh')
      .send({ refreshToken: state.refreshToken })
      .expect(200);
    expect(rotated.body.refreshToken).not.toBe(state.refreshToken);
    // The ACCESS token is not guaranteed to differ: an access JWT carries no
    // jti, so within the same second the claims and the RS256 signature are
    // identical. What rotates is the refresh token (rule 5) — and the fresh
    // pair must work, which the /me call below proves.

    const me = await http()
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${rotated.body.accessToken}`)
      .expect(200);
    expect(me.body.sub).toBe(state.customerId);

    // The rotated-away token is dead: presenting it again is reuse (rule 5).
    const replay = await http()
      .post('/v1/auth/refresh')
      .send({ refreshToken: state.refreshToken })
      .expect(401);
    expect(replay.body).toMatchObject({
      code: 'UNAUTHORIZED',
      details: { reason: 'revoked' },
    });

    state.accessToken = rotated.body.accessToken as string;
    state.refreshToken = rotated.body.refreshToken as string;
  }, 90_000);

  it('logout ends the session, and the same refresh token is then refused', async () => {
    const loggedOut = await http()
      .post('/v1/auth/logout')
      .send({ refreshToken: state.refreshToken })
      .expect(200);
    expect(loggedOut.body).toEqual({ ok: true });

    const afterLogout = await http()
      .post('/v1/auth/refresh')
      .send({ refreshToken: state.refreshToken })
      .expect(401);
    expect(afterLogout.body).toMatchObject({
      code: 'UNAUTHORIZED',
      details: { reason: 'revoked' },
    });
  }, 90_000);

  it('an ADMIN manages users through the gateway: list, refuse a STAFF-only write, suspend', async () => {
    const requested = await http()
      .post('/v1/auth/otp/request')
      .send({ email: ADMIN_EMAIL })
      .expect(202);
    expect(requested.body).toEqual({ ok: true });
    const adminCode = await waitForCode(mailpit.apiUrl, ADMIN_EMAIL);
    const login = await http()
      .post('/v1/auth/otp/verify')
      .send({ email: ADMIN_EMAIL, code: adminCode })
      .expect(200);
    const adminToken = login.body.accessToken as string;

    const page = await http()
      .get('/v1/users?limit=50')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(page.body).toMatchObject({ limit: 50, offset: 0 });
    expect(page.body.total).toBeGreaterThanOrEqual(2);
    const customer = (page.body.users as Array<{ id: string; email: string }>).find(
      (user) => user.email === CUSTOMER_EMAIL,
    );
    expect(customer).toBeDefined();
    expect(
      (page.body.users as Array<{ email: string; role: string; permissions: string[] }>).find(
        (user) => user.email === CUSTOMER_EMAIL,
      ),
    ).toMatchObject({ role: 'CUSTOMER', permissions: [] });

    // Permissions are a STAFF concept: a CUSTOMER is a 409, not a silent write.
    const notStaff = await http()
      .patch(`/v1/users/${customer!.id}/permissions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ permissions: ['sales:read'] })
      .expect(409);
    expect(notStaff.body).toMatchObject({ details: { reason: 'not_staff' } });

    const suspended = await http()
      .patch(`/v1/users/${customer!.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'SUSPENDED' })
      .expect(200);
    expect(suspended.body).toEqual({
      userId: customer!.id,
      status: 'SUSPENDED',
    });
  }, 120_000);

  it('the OpenAPI document describes every identity route with examples', async () => {
    const document = await http().get('/docs-json').expect(200);
    const paths = Object.keys(document.body.paths as Record<string, unknown>);
    for (const route of [
      '/v1/auth/register',
      '/v1/auth/otp/request',
      '/v1/auth/otp/verify',
      '/v1/auth/refresh',
      '/v1/auth/logout',
      '/v1/auth/me',
      '/v1/users',
      '/v1/users/{userId}/permissions',
      '/v1/users/{userId}/status',
    ]) {
      expect(paths).toContain(route);
    }

    const register = (
      document.body.paths as Record<
        string,
        { post: { requestBody: { content: Record<string, { examples: Record<string, { value: { email: string } }> }> }; responses: Record<string, unknown> } }
      >
    )['/v1/auth/register']!.post;
    expect(
      register.requestBody.content['application/json']!.examples['customer']!.value
        .email,
    ).toBe(CUSTOMER_EMAIL);
    expect(register.responses['201']).toBeDefined();
  }, 60_000);
});
