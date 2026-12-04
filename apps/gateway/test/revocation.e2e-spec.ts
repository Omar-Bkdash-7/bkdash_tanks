import { Controller, Get } from '@nestjs/common';
import { Public } from '../src/auth/public.decorator.js';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import * as amqp from 'amqplib';
import { SignJWT } from 'jose';
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { startRabbitMq, startRedis, type StartedRabbitMq, type StartedRedis } from '@bkdash/testing';
import {
  AUTH_SESSION_REVOKED_EVENT,
  makeEventEnvelope,
} from '@bkdash/contracts';
import { EventPublisher } from '@bkdash/messaging';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';

/**
 * M1.8 verification over real HTTP + real Redis + real RabbitMQ
 * (docs/tasks/m1.md): "a revoked session is rejected within seconds".
 *
 * The auth→outbox→broker half is already covered by M1.5/M1.6; this spec
 * covers the GATEWAY half: TWO full replicas (each with its own
 * `gateway.auth` consumer over the shared queue topology) consume
 * `auth.session.revoked` published to `bkdash.events`, ONE of them writes
 * the Redis keys — and BOTH reject the token (the shared store), within
 * seconds of the publish, for BOTH event shapes ({sid} and {userId}).
 *
 * The access-token TTL is 600s; the minted tokens live 15m so only the
 * revocation can 401 them.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';

/** The authenticated route the guards protect. */
@Controller('probe')
class ProbeController {
  @Public()
  @Get('open')
  open(): Record<string, boolean> {
    return { ok: true };
  }

  @Get('auth')
  auth(): Record<string, boolean> {
    return { ok: true };
  }
}

const config: AppConfig = {
  port: 0,
  logLevel: 'silent',
  baseCurrency: 'SYP',
  secondaryCurrency: 'USD',
  factoryTimezone: 'Asia/Damascus',
  payrollOvertimeCoefficient: 1.5,
  money: { amountDecimals: 2, priceDecimals: 6, quantityDecimals: 3 },
  pagination: { defaultLimit: 50, maxLimit: 200 },
};

/** Polls until `condition` holds or the budget is spent (asserts inside). */
async function eventually(
  condition: () => Promise<void>,
  budgetMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      await condition();
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw last ?? new Error('condition never held');
}

describe('gateway session revocation (e2e — two replicas, one shared Redis)', () => {
  let startedRedis: StartedRedis;
  let rabbit: StartedRabbitMq;
  let appA: INestApplication<App>;
  let appB: INestApplication<App>;
  let connection: ChannelModel;
  let publisher: EventPublisher;
  let signingKey: ReturnType<typeof createPrivateKey>;

  const mint = async (sub: string, sid: string): Promise<string> =>
    new SignJWT({ role: 'CUSTOMER', permissions: [], sid })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  const authed = (
    app: INestApplication<App>,
    token: string,
  ): request.Test =>
    request(app.getHttpServer())
      .get('/v1/probe/auth')
      .set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    startedRedis = await startRedis({ password: 'gw-revoke-e2e' });
    rabbit = await startRabbitMq();
    // The production wiring (no storage overrides).
    process.env['GATEWAY_REDIS_URL'] = startedRedis.url;

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    signingKey = createPrivateKey(
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const logger = createLogger({ level: 'silent' });
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString(),
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
    });

    const buildApp = async (): Promise<INestApplication<App>> => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          AppModule.forRoot({
            config,
            logger,
            auth,
            runtime: loadGatewayRuntimeConfig({
              GATEWAY_RABBITMQ_URL: rabbit.url,
              GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '600',
              // Tight general limits so the probe requests never matter.
              GATEWAY_RATE_LIMIT_IP: '500',
              GATEWAY_RATE_LIMIT_USER: '500',
            }),
          }),
        ],
        controllers: [ProbeController],
      }).compile();
      const app = moduleRef.createNestApplication();
      app.useGlobalFilters(new AllExceptionsFilter(logger));
      configureGatewayApp(app, auth.cors);
      await app.init();
      return app;
    };

    appA = await buildApp();
    appB = await buildApp();

    connection = await amqp.connect(rabbit.url);
    publisher = new EventPublisher({
      channel: (await connection.createConfirmChannel()) as ConfirmChannel,
    });
  }, 90_000);

  afterAll(async () => {
    delete process.env['GATEWAY_REDIS_URL'];
    await appA?.close();
    await appB?.close();
    await connection?.close();
    await rabbit?.stop();
    await startedRedis?.stop();
  });

  it('a {sid} revocation rejects the token within seconds — on BOTH replicas', async () => {
    const sub = randomUUID();
    const sid = randomUUID();
    const token = await mint(sub, sid);

    // Alive before the event...
    await authed(appA, token).expect(200);

    await publisher.publish(
      makeEventEnvelope({
        type: AUTH_SESSION_REVOKED_EVENT,
        version: 1,
        producer: 'auth',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor: { userId: sub },
        data: { sid },
      }),
    );

    // ...rejected within seconds, on BOTH replicas (one consumer wrote the
    // key, both read the same store).
    await eventually(async () => {
      const a = await authed(appA, token);
      expect(a.status).toBe(401);
      expect(a.body).toMatchObject({ message: 'Session revoked' });
      const b = await authed(appB, token);
      expect(b.status).toBe(401);
      expect(b.body).toMatchObject({ message: 'Session revoked' });
    });
  });

  it('a {userId} revocation (suspension) rejects EVERY session of the user within seconds', async () => {
    const sub = randomUUID();
    const token = await mint(sub, randomUUID());
    const tokenOtherSession = await mint(sub, randomUUID());

    await authed(appA, token).expect(200);
    await authed(appB, tokenOtherSession).expect(200);

    await publisher.publish(
      makeEventEnvelope({
        type: AUTH_SESSION_REVOKED_EVENT,
        version: 1,
        producer: 'auth',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor: { userId: sub },
        data: { userId: sub },
      }),
    );

    await eventually(async () => {
      expect((await authed(appA, token)).status).toBe(401);
      // A DIFFERENT session of the same user: dead too.
      expect((await authed(appB, tokenOtherSession)).status).toBe(401);
    });
  });

  it('an unrelated session of another user is unaffected', async () => {
    const sub = randomUUID();
    const token = await mint(sub, randomUUID());

    await publisher.publish(
      makeEventEnvelope({
        type: AUTH_SESSION_REVOKED_EVENT,
        version: 1,
        producer: 'auth',
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        actor: { userId: sub },
        data: { sid: randomUUID() }, // A session id this user never held.
      }),
    );

    // The consumer writes the key for the unknown sid; THIS session keeps
    // working (after the consumer had a moment to process the event).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await authed(appA, token).expect(200);
  });
});
