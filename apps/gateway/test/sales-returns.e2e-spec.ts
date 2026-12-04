import { spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  AllExceptionsFilter,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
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
// against the real inventory and sales services (the M2.11 pattern).
import { AppModule as GatewayModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { AppModule as InventoryModule } from '../../inventory/src/app.module.js';
import { PrismaService as InventoryPrisma } from '../../inventory/src/prisma/prisma.service.js';
import { AppModule as SalesModule } from '../../sales/src/app.module.js';
import { PrismaService as SalesPrisma } from '../../sales/src/prisma/prisma.service.js';

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const ADMIN_SUB = '0190f0aa-0000-7000-8000-0000000000ad';
const STAFF_SUB = '0190f0aa-0000-7000-8000-0000000000af';
const SID = '0190f0aa-0000-7000-8000-0000000000c1';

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
 * M4.9.1 through the gateway (docs/tasks/m4.md M4.9): `POST
 * /v1/returns/:id/retry` is the first sales route, and the test proves the
 * whole chain rather than the HTTP shape alone:
 *
 *   gateway (JWT + sales:write) → `sales.returns.retry` on RabbitMQ → sales
 *   republishes `sales.return.confirmed.v1` → inventory restocks the RESTOCK
 *   line → the answer travels back and the return reads APPLIED.
 *
 * The return is seeded straight into the sales database as FAILED (that is
 * inventory's earlier answer, not something a route produces). A token without
 * `sales:write` must never reach the queue, a second retry finds nothing
 * failed (409), and an unknown id is 404.
 */
describe('gateway returns retry (e2e)', () => {
  let inventoryDb: StartedPostgres;
  let salesDb: StartedPostgres;
  let rabbit: StartedRabbitMq;
  let redis: StartedRedis;
  let inventoryApp: INestApplication;
  let salesApp: INestApplication;
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let adminToken: string;
  let readerToken: string;
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

  const state: { itemId: string; returnId: string } = {
    itemId: '',
    returnId: '',
  };

  const http = () => request(gateway.getHttpServer());

  const mint = async (claims: {
    sub: string;
    role: 'ADMIN' | 'STAFF';
    permissions: string[];
  }): Promise<string> =>
    new SignJWT({
      role: claims.role,
      permissions: claims.permissions,
      sid: SID,
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  function migrate(app: 'inventory' | 'sales', url: string): void {
    const result = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', app],
      {
        cwd: repoRoot,
        env: { ...process.env, [`${app.toUpperCase()}_DATABASE_URL`]: url },
        encoding: 'utf8',
      },
    );
    if (result.status !== 0) {
      throw new Error(
        `prisma-loop ${app} failed:\n${result.stdout}\n${result.stderr}`,
      );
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
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${what}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  beforeAll(async () => {
    configureMoney({
      base: { code: 'SYP', decimals: 0 },
      secondary: { code: 'USD', decimals: 2 },
    });
    inventoryDb = await startPostgres();
    salesDb = await startPostgres();
    rabbit = await startRabbitMq();
    redis = await startRedis();
    migrate('inventory', inventoryDb.url);
    migrate('sales', salesDb.url);

    const logger = createLogger({ level: 'silent' });
    inventoryApp = (
      await Test.createTestingModule({
        imports: [
          InventoryModule.forRoot({
            config,
            logger,
            prismaUrl: inventoryDb.url,
            rabbitUrl: rabbit.url,
          }),
        ],
      }).compile()
    ).createNestApplication();
    await inventoryApp.init();

    // The item the return restocks: 5 on hand at 1,000 SYP each, so the
    // movement is visible in the balance afterwards.
    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    await inventoryPrisma.unit.create({
      data: { code: 'KG', name: 'Kilogram', kind: 'WEIGHT' },
    });
    const item = await inventoryPrisma.item.create({
      data: {
        sku: 'E2E-RET',
        type: 'TRADED_GOOD',
        name: 'E2E returned item',
        unitCode: 'KG',
        allowNegative: false,
      },
    });
    state.itemId = item.id;
    await inventoryPrisma.stockBalance.create({
      data: {
        itemId: item.id,
        onHand: '5',
        avgCostBase: '1000',
        valueBase: '5000',
      },
    });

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

    // The document the retry screen would show: an invoice that was sold with
    // costs, and its return already answered with a refusal.
    const salesPrisma = salesApp.get(SalesPrisma);
    const customer = await salesPrisma.customer.create({
      data: {
        code: 'E2E-RET-C',
        type: 'RETAIL',
        status: 'ACTIVE',
        name: 'E2E returns customer',
      },
    });
    const invoice = await salesPrisma.invoice.create({
      data: {
        invoiceNo: 'INV-2026-900001',
        customerId: customer.id,
        customerName: customer.name,
        status: 'CONFIRMED',
        currency: 'SYP',
        fxRate: '1',
        invoiceDate: new Date('2026-04-01T00:00:00Z'),
        deliveryMethod: 'PICKUP',
        subtotal: '2000',
        total: '2000',
        totalBase: '2000',
        confirmedAt: new Date('2026-04-01T00:00:00Z'),
        lines: {
          create: [
            {
              lineNo: 1,
              itemId: state.itemId,
              itemSku: 'E2E-RET',
              itemName: 'E2E returned item',
              unitCode: 'KG',
              quantity: '4',
              unitPrice: '500',
              lineTotal: '2000',
              unitCostBase: '1000',
              returnedQty: '2',
            },
          ],
        },
      },
      include: { lines: true },
    });
    const returned = await salesPrisma.salesReturn.create({
      data: {
        returnNo: 'RET-2026-900001',
        invoiceId: invoice.id,
        customerId: customer.id,
        status: 'CONFIRMED',
        inventoryStatus: 'FAILED',
        reason: 'two kilos came back damaged',
        returnDate: new Date('2026-04-02T00:00:00Z'),
        currency: 'SYP',
        fxRate: '1',
        total: '1000',
        totalBase: '1000',
        confirmedAt: new Date('2026-04-02T00:00:00Z'),
        lines: {
          create: [
            {
              invoiceLineId: invoice.lines[0]!.id,
              itemId: state.itemId,
              itemSku: 'E2E-RET',
              itemName: 'E2E returned item',
              quantity: '2',
              unitPrice: '500',
              lineTotal: '1000',
              condition: 'RESTOCK',
            },
          ],
        },
      },
    });
    state.returnId = returned.id;

    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    signingKey = createPrivateKey(
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString(),
      GATEWAY_JWT_KID: KID,
      GATEWAY_JWT_ISSUER: ISSUER,
    });

    process.env['GATEWAY_REDIS_URL'] = redis.url;
    gateway = (
      await Test.createTestingModule({
        imports: [
          GatewayModule.forRoot({
            config,
            logger,
            auth,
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
    configureGatewayApp(gateway, auth.cors);
    await gateway.init();
    delete process.env['GATEWAY_REDIS_URL'];

    adminToken = await mint({
      sub: ADMIN_SUB,
      role: 'ADMIN',
      permissions: [...ALL_PERMISSIONS],
    });
    readerToken = await mint({
      sub: STAFF_SUB,
      role: 'STAFF',
      permissions: ['sales:read'],
    });
  }, 300_000);

  afterAll(async () => {
    await gateway?.close().catch(() => undefined);
    await salesApp?.close().catch(() => undefined);
    await inventoryApp?.close().catch(() => undefined);
    await redis?.stop();
    await rabbit?.stop();
    await salesDb?.stop();
    await inventoryDb?.stop();
  }, 120_000);

  it('documents the route in the OpenAPI schema', async () => {
    const schema = await http().get('/docs-json').expect(200);
    const path = (schema.body.paths as Record<string, unknown>)[
      '/v1/returns/{returnId}/retry'
    ] as
      | {
          post?: {
            tags?: string[];
            summary?: string;
            responses?: Record<string, unknown>;
            security?: Array<Record<string, unknown>>;
          };
        }
      | undefined;
    expect(path?.post).toBeDefined();
    expect(path?.post?.tags).toEqual(['returns']);
    expect(path?.post?.summary).toContain('Republish');
    expect(Object.keys(path?.post?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '404', '409', '422', '502', '503']),
    );
    expect(path?.post?.security).toEqual([{ authAccessToken: [] }]);
  });

  it('refuses a read-only token before it reaches the queue', async () => {
    const response = await http()
      .post(`/v1/returns/${state.returnId}/retry`)
      .set('authorization', `Bearer ${readerToken}`);
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'forbidden' });

    const salesPrisma = salesApp.get(SalesPrisma);
    expect(
      await salesPrisma.outboxEvent.count({
        where: { aggregateId: state.returnId },
      }),
    ).toBe(0);
  });

  it('answers 404 for a return that does not exist', async () => {
    const response = await http()
      .post('/v1/returns/0190f0aa-0000-7000-8000-000000000000/retry')
      .set('authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(404);
  });

  it('retries the restock through /v1/returns/:id/retry and settles APPLIED', async () => {
    const retried = await http()
      .post(`/v1/returns/${state.returnId}/retry`)
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(retried.body.salesReturn).toMatchObject({
      returnId: state.returnId,
      status: 'CONFIRMED',
      inventoryStatus: 'PENDING',
      total: '1000',
    });

    // The event came from the sales service's own queue handler, not from the
    // test: the gateway really reached `sales.returns.retry`.
    const salesPrisma = salesApp.get(SalesPrisma);
    const events = await until('the republished return event', async () => {
      const rows = await salesPrisma.outboxEvent.findMany({
        where: {
          aggregateId: state.returnId,
          type: 'sales.return.confirmed.v1',
        },
      });
      return rows.length > 0 ? rows : null;
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      returnId: state.returnId,
      currency: 'SYP',
      totalBase: '1000',
      lines: [{ itemId: state.itemId, quantity: '2', condition: 'RESTOCK' }],
    });

    // inventory restocks the RESTOCK line, then answers, and sales records it.
    const inventoryPrisma = inventoryApp.get(InventoryPrisma);
    const balance = await until('the restock to land', async () => {
      const row = await inventoryPrisma.stockBalance.findUnique({
        where: { itemId: state.itemId },
      });
      return row !== null && row.onHand.toString() === '7' ? row : null;
    });
    expect(balance.avgCostBase.toString()).toBe('1000');
    expect(balance.valueBase.toString()).toBe('7000');

    const applied = await until('the return to read APPLIED', async () => {
      const row = await salesPrisma.salesReturn.findUnique({
        where: { id: state.returnId },
      });
      return row?.inventoryStatus === 'APPLIED' ? row : null;
    });
    expect(applied.status).toBe('CONFIRMED');

    // Nothing is left to retry, and the second call says so.
    const again = await http()
      .post(`/v1/returns/${state.returnId}/retry`)
      .set('authorization', `Bearer ${adminToken}`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'not_failed' });
  });
});
