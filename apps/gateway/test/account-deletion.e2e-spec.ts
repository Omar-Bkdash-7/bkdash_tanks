import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllExceptionsFilter, createLogger, type AppConfig } from '@bkdash/common';
import { configureMoney } from '@bkdash/money';
import {
  startPostgres,
  startRabbitMq,
  startRedis,
  type StartedPostgres,
  type StartedRabbitMq,
  type StartedRedis,
} from '@bkdash/testing';

// Relative imports on purpose: the e2e exercises the gateway's OWN wiring
// against the real auth and sales services (the M0.6/M2.11 patterns).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as AuthModule } from '../../auth/src/app.module.js';
import { loadAuthRuntimeConfig } from '../../auth/src/config/auth.config.js';
import { PrismaService as AuthPrisma } from '../../auth/src/prisma/prisma.service.js';
import { AppModule as SalesModule } from '../../sales/src/app.module.js';
import { PrismaService as SalesPrisma } from '../../sales/src/prisma/prisma.service.js';

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';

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
 * P0.8 verification over real HTTP, with the real auth and sales services and
 * the real outbox/broker in between:
 *
 * - a customer with a zero balance and no open order is erased: the auth row
 *   is anonymised and suspended, every session dies, the customer master row
 *   loses its PII, and the ledger/order history stays;
 * - a non-zero balance and an in-flight order each refuse with their stable
 *   code and leave BOTH services untouched;
 * - a STAFF account cannot self-delete from the customer surface.
 */
describe('gateway account deletion (e2e)', () => {
  let authDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let redis: StartedRedis;
  let authApp: INestApplication;
  let salesApp: INestApplication;
  let gateway: INestApplication<App>;
  let authPrisma: AuthPrisma;
  let salesPrisma: SalesPrisma;
  let signingKey: ReturnType<typeof createPrivateKey>;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  const http = () => request(gateway.getHttpServer());

  const mint = async (sub: string, rol: 'CUSTOMER' | 'STAFF'): Promise<string> =>
    new SignJWT({ role: rol, permissions: [], sid: randomUUID() })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  function migrate(app: 'auth' | 'sales', url: string): void {
    const result = spawnSync(process.execPath, ['scripts/prisma-loop.mjs', 'migrate-deploy', app], {
      cwd: repoRoot,
      env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`);
    }
  }

  async function until<T>(
    what: string,
    read: () => Promise<T | null>,
    timeoutMs = 30_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value !== null) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function seedAccount(options: {
    email: string;
    phone: string;
    role?: 'CUSTOMER' | 'STAFF';
    customer?: boolean;
    code?: string;
  }): Promise<{ userId: string; customerId: string | null }> {
    const user = await authPrisma.user.create({
      data: {
        email: options.email,
        phone: options.phone,
        fullName: 'Delete Me',
        role: options.role ?? 'CUSTOMER',
        status: 'ACTIVE',
        locale: 'en',
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
      },
    });
    if (options.customer === false) {
      return { userId: user.id, customerId: null };
    }
    const customer = await salesPrisma.customer.create({
      data: {
        code: options.code ?? `E2E-${user.id.slice(-6).toUpperCase()}`,
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'Delete Me',
        contactName: 'Delete Me',
        phone: options.phone,
        email: options.email,
        address: 'Somewhere 1',
        city: 'Damascus',
        userId: user.id,
      },
    });
    return { userId: user.id, customerId: customer.id };
  }

  async function addLedger(
    customerId: string,
    entries: Array<{ currency: string; amount: string; key: string }>,
  ): Promise<void> {
    await salesPrisma.customerLedgerEntry.createMany({
      data: entries.map((entry) => ({
        customerId,
        currency: entry.currency,
        amount: entry.amount,
        fxRate: '1',
        baseAmount: entry.amount,
        entryType: 'ADJUSTMENT',
        sourceType: 'e2e',
        businessDate: new Date('2026-12-01T00:00:00Z'),
        idempotencyKey: entry.key,
      })),
    });
  }

  async function addOrder(customerId: string, status: 'REQUESTED' | 'INVOICED'): Promise<void> {
    await salesPrisma.salesOrder.create({
      data: {
        orderNo: `SO-2026-${Math.floor(Math.random() * 900000 + 100000)}`,
        customerId,
        status,
        source: 'CUSTOMER_APP',
        currency: 'SYP',
        fxRate: '1',
        orderDate: new Date('2026-12-01T00:00:00Z'),
        deliveryMethod: 'PICKUP',
        subtotal: '0',
        total: '0',
        totalBase: '0',
      },
    });
  }

  async function addRefreshToken(userId: string): Promise<string> {
    const row = await authPrisma.refreshToken.create({
      data: {
        id: randomUUID(),
        userId,
        familyId: randomUUID(),
        tokenHash: randomUUID().replaceAll('-', '').repeat(2),
        userAgent: 'bkdash-app/1.0',
        ip: '203.0.113.8',
        deviceName: 'Pixel e2e',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    return row.id;
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    authDb = await startPostgres();
    salesDb = await startPostgres();
    rabbit = await startRabbitMq();
    redis = await startRedis();
    migrate('auth', authDb.url);
    migrate('sales', salesDb.url);

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    signingKey = createPrivateKey(privatePem);
    const logger = createLogger({ level: 'silent' });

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
    authApp = (
      await Test.createTestingModule({
        imports: [
          AuthModule.forRoot({
            config,
            logger,
            auth,
            prismaUrl: authDb.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await authApp.init();
    authPrisma = authApp.get(AuthPrisma);

    salesApp = (
      await Test.createTestingModule({
        imports: [
          SalesModule.forRoot({
            config,
            logger,
            prismaUrl: salesDb.url,
            rabbitUrl: rabbit.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await salesApp.init();
    salesPrisma = salesApp.get(SalesPrisma);

    process.env['GATEWAY_REDIS_URL'] = redis.url;
    const gatewayAuth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicPem,
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
    });
    gateway = (
      await Test.createTestingModule({
        imports: [
          GatewayModule.forRoot({
            config,
            logger,
            auth: gatewayAuth,
            runtime: loadGatewayRuntimeConfig({
              GATEWAY_RABBITMQ_URL: rabbit.url,
              GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '900',
              GATEWAY_RATE_LIMIT_IP: '1000',
              GATEWAY_RATE_LIMIT_USER: '1000',
              GATEWAY_RATE_LIMIT_OTP: '100',
            }),
          }),
        ],
      }).compile()
    ).createNestApplication();
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, gatewayAuth.cors);
    await gateway.init();
    delete process.env['GATEWAY_REDIS_URL'];
  }, 300_000);

  afterAll(async () => {
    await gateway?.close().catch(() => undefined);
    await salesApp?.close().catch(() => undefined);
    await authApp?.close().catch(() => undefined);
    await redis?.stop();
    await rabbit?.stop();
    await salesDb?.stop();
    await authDb?.stop();
  }, 120_000);

  it('documents DELETE /v1/me in the OpenAPI schema', async () => {
    const schema = await http().get('/docs-json').expect(200);
    const route = (schema.body.paths as Record<string, Record<string, unknown>>)['/v1/me'];
    expect(route?.['delete']).toBeDefined();
    expect(route?.['get']).toBeDefined();
  });

  it('erases the account and keeps the ledger history (200)', async () => {
    const { userId, customerId } = await seedAccount({
      email: 'erase.me@example.com',
      phone: '+9647701000001',
      code: 'E2E-ERASE',
    });
    const token = await mint(userId, 'CUSTOMER');
    const tokenRowId = await addRefreshToken(userId);
    await authPrisma.authEvent.create({
      data: { userId, email: 'erase.me@example.com', type: 'LOGIN' },
    });
    await addLedger(customerId!, [
      { currency: 'SYP', amount: '50000', key: 'erase-syp-debit' },
      { currency: 'SYP', amount: '-50000', key: 'erase-syp-credit' },
    ]);
    await addOrder(customerId!, 'INVOICED');

    await http()
      .delete('/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200)
      .expect({ ok: true });

    const user = await until('the auth row to be anonymised', async () => {
      const row = await authPrisma.user.findUnique({ where: { id: userId } });
      return row?.email.startsWith('deleted-') ? row : null;
    });
    expect(user).toMatchObject({
      fullName: 'Deleted user',
      status: 'SUSPENDED',
      emailVerifiedAt: null,
      lastLoginAt: null,
    });
    expect(user.email).not.toContain('erase.me');
    expect(user.phone).toMatch(/^\+0\d{14}$/);

    const tokenRow = await authPrisma.refreshToken.findUniqueOrThrow({
      where: { id: tokenRowId },
    });
    expect(tokenRow.revokedAt).not.toBeNull();
    expect(tokenRow.userAgent).toBeNull();
    expect(tokenRow.ip).toBeNull();
    expect(tokenRow.deviceName).toBeNull();

    const audit = await authPrisma.authEvent.findFirst({
      where: { userId, type: 'ACCOUNT_DELETED' },
    });
    expect(audit).not.toBeNull();
    // The old OTP/login audit rows keep their security value, not the address.
    const addressed = await authPrisma.authEvent.count({
      where: { userId, email: { not: null } },
    });
    expect(addressed).toBe(0);

    const customer = await until('the customer row to be anonymised', async () => {
      const row = await salesPrisma.customer.findUnique({
        where: { id: customerId! },
      });
      return row?.name.startsWith('Deleted customer') ? row : null;
    });
    expect(customer).toMatchObject({
      name: 'Deleted customer E2E-ERASE',
      status: 'BLOCKED',
      contactName: null,
      phone: null,
      email: null,
      address: null,
      city: null,
      notes: null,
      taxNumber: null,
      priceListId: null,
      paymentTermsDays: null,
    });
    expect(customer.creditLimitBase?.toString()).toBe('0');

    // The financial history did not move: same two entries, netting to zero.
    const entries = await salesPrisma.customerLedgerEntry.findMany({
      where: { customerId: customerId! },
      orderBy: { amount: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(0);
    expect(await salesPrisma.salesOrder.count({ where: { customerId: customerId! } })).toBe(1);

    // The token that asked is dead: the session event reached the gateway.
    await until('the old access token to be refused', async () => {
      const response = await http().get('/v1/me').set('Authorization', `Bearer ${token}`);
      return response.status === 401 ? response : null;
    });
  }, 120_000);

  it('refuses a non-zero balance with 409 balance_not_zero', async () => {
    const { userId, customerId } = await seedAccount({
      email: 'owes.money@example.com',
      phone: '+9647701000002',
      code: 'E2E-OWES',
    });
    const token = await mint(userId, 'CUSTOMER');
    await addLedger(customerId!, [{ currency: 'SYP', amount: '7500', key: 'owes-syp-1' }]);

    const response = await http()
      .delete('/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(409);
    expect(response.body).toMatchObject({ code: 'balance_not_zero' });

    // Neither side moved.
    expect((await authPrisma.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(
      'owes.money@example.com',
    );
    expect(
      (await salesPrisma.customer.findUniqueOrThrow({ where: { id: customerId! } })).phone,
    ).toBe('+9647701000002');

    // The token still works: a refusal is not a logout.
    await http().get('/v1/me').set('Authorization', `Bearer ${token}`).expect(200);
  });

  it('refuses an in-flight order with 409 open_orders', async () => {
    const { userId, customerId } = await seedAccount({
      email: 'still.ordering@example.com',
      phone: '+9647701000003',
      code: 'E2E-ORDER',
    });
    const token = await mint(userId, 'CUSTOMER');
    await addOrder(customerId!, 'REQUESTED');

    const response = await http()
      .delete('/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(409);
    expect(response.body).toMatchObject({ code: 'open_orders' });

    expect((await authPrisma.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(
      'still.ordering@example.com',
    );
    expect(
      (await salesPrisma.customer.findUniqueOrThrow({ where: { id: customerId! } })).status,
    ).toBe('ACTIVE');
  });

  it('allows an account with no customer record to erase itself', async () => {
    const { userId } = await seedAccount({
      email: 'no.customer@example.com',
      phone: '+9647701000004',
      customer: false,
    });
    const token = await mint(userId, 'CUSTOMER');

    await http().delete('/v1/me').set('Authorization', `Bearer ${token}`).expect(200);

    const user = await authPrisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    expect(user.email).toMatch(/^deleted-/);
    expect(user.status).toBe('SUSPENDED');
  });

  it('refuses a STAFF account with 403 account_not_deletable', async () => {
    const { userId } = await seedAccount({
      email: 'staff.self@example.com',
      phone: '+9647701000005',
      role: 'STAFF',
      customer: false,
    });
    const token = await mint(userId, 'STAFF');

    const response = await http()
      .delete('/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
    expect(response.body).toMatchObject({ code: 'account_not_deletable' });

    expect((await authPrisma.user.findUniqueOrThrow({ where: { id: userId } })).email).toBe(
      'staff.self@example.com',
    );
  });
});
