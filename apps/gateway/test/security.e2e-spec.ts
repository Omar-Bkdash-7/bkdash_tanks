import { Body, Controller, Get, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { SignJWT } from 'jose';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import {
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import { ZodValidationPipe } from '../src/http/zod-validation.pipe.js';
import { CurrentUser } from '../src/auth/current-user.decorator.js';
import { Public } from '../src/auth/public.decorator.js';
import { Roles } from '../src/auth/roles.decorator.js';
import { RequirePermissions } from '../src/auth/permissions.decorator.js';
import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { z } from 'zod';
import { ThrottlerStorageService } from '@nestjs/throttler';

/**
 * M1.7 verification over a real HTTP server (docs/tasks/m1.md):
 *
 *   no token → 401; an expired token → 401; a valid token of the wrong
 *   role → 403; a valid token without the permission → 403 (and the ADMIN
 *   claim passes without special-casing); `/docs` serves the schema;
 *   helmet + configurable CORS + the common error envelope + zod input
 *   validation work end-to-end.
 *
 * The gateway verifies LOCALLY: the test holds the private key (as auth
 * would) and mints its own tokens — no auth service is needed here, which
 * is the entire point of rule 4 (docs/design/04-auth.md).
 */

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';
const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const ALLOWED_ORIGIN = 'http://front.local';

/** The probe routes — the guards' consumers in this spec, not app code. */
@Controller('probe')
class ProbeController {
  @Public()
  @Get('public')
  open(): Record<string, boolean> {
    return { open: true };
  }

  @Get('auth')
  anyAuth(@CurrentUser() user: unknown): Record<string, unknown> {
    const claims = user as {
      sub: string;
      role: string;
      permissions: string[];
      sid: string;
    };
    return {
      sub: claims.sub,
      role: claims.role,
      permissions: claims.permissions,
      sid: claims.sid,
    };
  }

  @Roles('ADMIN')
  @Get('admin-only')
  adminOnly(@CurrentUser() user: unknown): Record<string, string> {
    return { role: (user as { role: string }).role };
  }

  @RequirePermissions('sales:write')
  @Get('sales-write')
  salesWrite(): Record<string, boolean> {
    return { ok: true };
  }

  @Post('echo')
  echo(
    @Body(
      new ZodValidationPipe(
        z.object({ name: z.string().min(1) }).strict(),
      ),
    )
    body: { name: string },
  ): { name: string } {
    return body;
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

interface ClaimsInput {
  sub: string;
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER';
  permissions: string[];
}

describe('gateway security (e2e)', () => {
  let app: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;

  /** Mints tokens exactly as auth does (rule 4): RS256 + kid + iss. */
  const mint = async (
    claims: ClaimsInput,
    options?: { expired?: boolean; kid?: string },
  ): Promise<string> =>
    new SignJWT({
      role: claims.role,
      permissions: claims.permissions,
      sid: SID,
    })
      .setProtectedHeader({
        alg: 'RS256',
        kid: options?.kid ?? KID,
        typ: 'JWT',
      })
      .setSubject(claims.sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(options?.expired ? -60 : '15m')
      .sign(signingKey);

  beforeAll(async () => {
    // The key pair as auth would hold it: the test signs with the private
    // half, the gateway config receives ONLY the public half.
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
      GATEWAY_CORS_ORIGINS: ALLOWED_ORIGIN,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime: loadGatewayRuntimeConfig({}),
          // No Redis in this suite: in-process throttler storage and an
          // empty revocation store (the M1.8 e2e exercises the real ones).
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
        }),
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(app, auth.cors);
    await app.init();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  it('no token gives 401 with the common error envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/v1/probe/auth')
      .expect(401);
    expect(response.body).toMatchObject({
      code: 'missing_token',
      message: 'Missing bearer token',
    });
    expect(response.body.correlationId).toBe(response.headers['x-correlation-id']);
  });

  it('an expired token gives 401', async () => {
    const token = await mint(
      { sub: SUB, role: 'ADMIN', permissions: [] },
      { expired: true },
    );
    const response = await request(app.getHttpServer())
      .get('/v1/probe/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);
    expect(response.body).toMatchObject({ code: 'invalid_token' });
  });

  it('a token minted for another kid gives 401 (key selection fails at the guard)', async () => {
    const token = await mint(
      { sub: SUB, role: 'ADMIN', permissions: [] },
      { kid: 'another-generation' },
    );
    await request(app.getHttpServer())
      .get('/v1/probe/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);
  });

  it('a valid token passes and the route sees the verified claims', async () => {
    const token = await mint({
      sub: SUB,
      role: 'STAFF',
      permissions: ['sales:read'],
    });
    const response = await request(app.getHttpServer())
      .get('/v1/probe/auth')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body).toEqual({
      sub: SUB,
      role: 'STAFF',
      permissions: ['sales:read'],
      sid: SID,
    });
  });

  it('a missing ROLE gives 403 (a valid CUSTOMER on an ADMIN route)', async () => {
    const token = await mint({ sub: SUB, role: 'CUSTOMER', permissions: [] });
    const response = await request(app.getHttpServer())
      .get('/v1/probe/admin-only')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
    expect(response.body).toMatchObject({
      code: 'forbidden',
      message: 'This route requires one of the roles: ADMIN',
    });
  });

  it('a missing PERMISSION gives 403 (a valid STAFF holding only sales:read)', async () => {
    const token = await mint({
      sub: SUB,
      role: 'STAFF',
      permissions: ['sales:read'],
    });
    const response = await request(app.getHttpServer())
      .get('/v1/probe/sales-write')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
    expect(response.body).toMatchObject({
      code: 'forbidden',
      message: 'Missing permission: sales:write',
    });
  });

  it('the ADMIN claim passes permission routes WITHOUT the guard special-casing the role', async () => {
    // The whole catalog is IN the claim (auth resolved it at mint time).
    const token = await mint({
      sub: SUB,
      role: 'ADMIN',
      permissions: Array.from({ length: 2 }, () => 'sales:read').concat(
        'sales:write',
      ),
    });
    await request(app.getHttpServer())
      .get('/v1/probe/sales-write')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  });

  it('@Public routes answer without a token; the health probes stay unauthenticated', async () => {
    await request(app.getHttpServer()).get('/v1/probe/public').expect(200);
    await request(app.getHttpServer()).get('/health/live').expect(200);
    await request(app.getHttpServer()).get('/health/ready').expect(200);
  });

  it('/docs serves the schema: the UI at /docs and the OpenAPI JSON at /docs-json', async () => {
    const ui = await request(app.getHttpServer()).get('/docs').expect(200);
    expect(ui.text).toContain('swagger-ui');

    const schema = await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200)
      .expect('Content-Type', /json/);
    expect(schema.body.openapi).toMatch(/^3\.0\.\d+/);
    expect(schema.body.info.title).toBe('bkdash API — /v1 contract');
    // The bearer scheme the API documents (rule 4).
    expect(schema.body.components.securitySchemes).toMatchObject({
      authAccessToken: { type: 'http', scheme: 'bearer' },
    });
    // The probe routes are documented too (the /v1 prefix is part of the
    // documented path).
    expect(Object.keys(schema.body.paths)).toContain('/v1/probe/auth');
  });

  it('helmet adds the security headers to every response', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/live')
      .expect(200);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBeDefined();
  });

  it('CORS is configurable: the allowed origin is reflected, a stranger is not', async () => {
    const allowed = await request(app.getHttpServer())
      .get('/v1/probe/public')
      .set('Origin', ALLOWED_ORIGIN)
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);

    const stranger = await request(app.getHttpServer())
      .get('/v1/probe/public')
      .set('Origin', 'http://evil.example')
      .expect(200);
    expect(stranger.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('input validation: a valid body echoes, an invalid one answers 400 with the details', async () => {
    const token = await mint({ sub: SUB, role: 'STAFF', permissions: [] });

    const good = await request(app.getHttpServer())
      .post('/v1/probe/echo')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'widget' })
      .expect(201);
    expect(good.body).toEqual({ name: 'widget' });

    const bad = await request(app.getHttpServer())
      .post('/v1/probe/echo')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '' })
      .expect(400);
    expect(bad.body).toMatchObject({
      code: 'body_validation',
      message: 'Validation failed',
    });
    // The filter renders the extra response key inside `details`.
    expect(Array.isArray(bad.body.details.issues)).toBe(true);
  });
});
