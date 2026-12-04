import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { ThrottlerStorageService } from '@nestjs/throttler';

/** The validated config built inline — a unit test needs no environment. */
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

/**
 * The gateway skeleton over HTTP without containers (docs/tasks/m1.md
 * M1.7): the identity route under `/v1`, the health probes UNPREFIXED and
 * UNAUTHENTICATED (the guard exempts them — the gateway registers no
 * database readiness indicator), and the common error envelope.
 */
describe('gateway skeleton over HTTP (unit)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const logger = createLogger({ level: 'silent' });
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      GATEWAY_JWT_KID: 'unit-key-1',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime: loadGatewayRuntimeConfig({}),
          // No Redis in unit tests: the package's in-process throttler
          // storage and an empty revocation store.
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
        }),
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(app, auth.cors);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('the identity route answers at /v1 (the global prefix), not at /', async () => {
    const prefixed = await request(app.getHttpServer()).get('/v1/').expect(200);
    expect(prefixed.body).toEqual({ service: 'bkdash-gateway' });
    expect(prefixed.headers['x-correlation-id']).toBeDefined();

    await request(app.getHttpServer()).get('/').expect(404);
  });

  it('/health/live and /health/ready are unprefixed, public and OK with NO indicators', async () => {
    const live = await request(app.getHttpServer()).get('/health/live').expect(200);
    expect(live.body.status).toBe('ok');
    // No database readiness indicator is registered (16-libs.md): ready is
    // the process's own answer.
    const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(ready.body.status).toBe('ok');
  });

  it('an unknown route answers the common error envelope with its own correlation id', async () => {
    const response = await request(app.getHttpServer())
      .get('/v1/nowhere')
      .expect(404);
    expect(response.body).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Cannot GET /v1/nowhere',
    });
    expect(response.body.correlationId).toBe(response.headers['x-correlation-id']);
  });
});
