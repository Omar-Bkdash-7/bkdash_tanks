import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AllExceptionsFilter,
  businessDate,
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import {
  FINANCE_ACCOUNTS_LIST_RPC,
  FINANCE_REPORTS_PROFIT_LOSS_RPC,
  INVENTORY_STOCK_BALANCES_LIST_RPC,
  PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC,
  SALES_CUSTOMERS_EXPOSURE_RPC,
} from '@bkdash/contracts';

import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { ExchangeRateCache } from '../src/finance/exchange-rates.js';
import { MemoryReportCache } from '../src/finance/report-cache.js';
import { EXCHANGE_RATES, REPORT_CACHE } from '../src/tokens.js';
import type { DomainRpcTransport } from '../src/domain/domain-rpc.client.js';

/**
 * M5.9.2's dashboard (docs/tasks/m5.md): `/v1/dashboard` composes five services
 * in parallel, marks a part whose service is down instead of failing, and is
 * `reports:read` only.
 *
 * The fake transport throws where a real one would: a timeout-shaped error for
 * one service (the RpcClient's own message) and a broken connection for
 * another, so the aggregator's classification is the thing under test.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000e1';
const SID = '0190f0aa-0000-7000-8000-0000000000e2';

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

interface Call {
  queue: string;
  payload: Record<string, unknown>;
}

class FakeTransport implements DomainRpcTransport {
  readonly calls: Call[] = [];
  readonly replies = new Map<
    string,
    (payload: Record<string, unknown>) => unknown
  >();
  readonly failures = new Map<string, () => Error>();

  reply(queue: string, handler: (payload: Record<string, unknown>) => unknown): void {
    this.replies.set(queue, handler);
  }

  fail(queue: string, error: () => Error): void {
    this.failures.set(queue, error);
  }

  heal(): void {
    this.failures.clear();
  }

  async request<T = unknown>(
    _exchange: string,
    routingKey: string,
    payload: unknown,
  ): Promise<T> {
    const body = payload as Record<string, unknown>;
    this.calls.push({ queue: routingKey, payload: body });

    const failure = this.failures.get(routingKey);
    if (failure !== undefined) throw failure();

    const handler = this.replies.get(routingKey);
    if (handler === undefined) {
      throw new Error(`no fake reply for ${routingKey}`);
    }
    return handler(body) as T;
  }

  count(queue: string): number {
    return this.calls.filter((call) => call.queue === queue).length;
  }

  last(queue: string): Call | undefined {
    return this.calls.filter((call) => call.queue === queue).at(-1);
  }
}

const DAY = businessDate(config.factoryTimezone);

describe('gateway dashboard (e2e)', () => {
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let reportsToken: string;
  let financeToken: string;
  const transport = new FakeTransport();
  const rateCache = new ExchangeRateCache();

  const mint = async (permissions: string[]): Promise<string> =>
    new SignJWT({ role: 'STAFF', permissions, sid: SID })
      .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
      .setSubject(SUB)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(signingKey);

  beforeAll(async () => {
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
      GATEWAY_CORS_ORIGINS: 'http://front.local',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime: loadGatewayRuntimeConfig({}),
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
          domainTransport: transport,
        }),
      ],
    })
      .overrideProvider(EXCHANGE_RATES)
      .useValue(rateCache)
      .overrideProvider(REPORT_CACHE)
      .useValue(new MemoryReportCache())
      .compile();

    gateway = moduleRef.createNestApplication();
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, auth.cors);
    await gateway.init();

    reportsToken = await mint(['reports:read']);
    financeToken = await mint(['finance:read']);

    // The secondary-currency rate the exposure is asked to convert with.
    rateCache.setBaseCurrency('SYP');
    rateCache.set('USD', '15000');

    replyAll();
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());

  /** The five replies the dashboard needs. */
  function replyAll(): void {
    transport.reply(SALES_CUSTOMERS_EXPOSURE_RPC, () => ({
      ok: true,
      fxRate: '15000',
      customers: [
        {
          customerId: '0190f0aa-0000-7000-8000-0000000000f1',
          code: 'C-1',
          name: 'Customer one',
          balances: [{ currency: 'SYP', amount: '1000000' }],
          exposureBase: '1000000.00',
          creditLimitBase: '500000.00',
          headroomBase: '-500000.00',
          overLimit: true,
        },
        {
          customerId: '0190f0aa-0000-7000-8000-0000000000f2',
          code: 'C-2',
          name: 'Customer two',
          balances: [{ currency: 'SYP', amount: '500000' }],
          exposureBase: '500000.00',
          creditLimitBase: null,
          headroomBase: null,
          overLimit: false,
        },
      ],
      totalExposureBase: '1500000.00',
    }));

    transport.reply(PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC, () => ({
      ok: true,
      asOf: DAY,
      rows: [],
      totals: [{ currency: 'SYP', outstanding: '250000.00' }],
      buckets: [{ bucket: 'NOT_DUE', outstanding: '250000.00' }],
    }));

    transport.reply(INVENTORY_STOCK_BALANCES_LIST_RPC, () => ({
      ok: true,
      balances: [
        {
          itemId: '0190f0aa-0000-7000-8000-0000000000f3',
          sku: 'TANK-1000',
          name: 'Tank 1000',
          nameEn: null,
          type: 'FINISHED_GOOD',
          unitCode: 'PCS',
          unitName: 'Piece',
          onHand: '10',
          reserved: '0',
          available: '10',
          minStockLevel: '2',
          lowStock: false,
          lastMovementAt: null,
          avgCostBase: '150000.000000',
          valueBase: '1500000',
        },
        {
          itemId: '0190f0aa-0000-7000-8000-0000000000f4',
          sku: 'RAW-1',
          name: 'Raw one',
          nameEn: null,
          type: 'RAW_MATERIAL',
          unitCode: 'KG',
          unitName: 'Kilogram',
          onHand: '5',
          reserved: '0',
          available: '5',
          minStockLevel: '6',
          lowStock: true,
          lastMovementAt: null,
          avgCostBase: '50000.000000',
          valueBase: '250000',
        },
      ],
      total: 2,
      limit: 100,
      offset: 0,
      costsVisible: true,
    }));

    transport.reply(FINANCE_ACCOUNTS_LIST_RPC, () => ({
      ok: true,
      accounts: [
        {
          accountId: '0190f0aa-0000-7000-8000-0000000000f5',
          code: 'CASH-SYP',
          name: 'Cash SYP',
          type: 'CASH',
          currency: 'SYP',
          openingBalance: '100000',
          openingDate: '2026-01-01',
          isDefault: true,
          isActive: true,
          balance: '400000.00',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      total: 1,
      limit: 100,
      offset: 0,
    }));

    transport.reply(FINANCE_REPORTS_PROFIT_LOSS_RPC, () => ({
      ok: true,
      from: DAY,
      to: DAY,
      baseCurrency: 'SYP',
      revenue: '1200000.00',
      returns: '0.00',
      costOfGoodsSold: '700000.00',
      grossProfit: '500000.00',
      expenses: '0.00',
      wages: '0.00',
      netProfit: '500000.00',
    }));
  }

  it('needs a token', async () => {
    await http().get('/v1/dashboard').expect(401);
  });

  it('refuses a reader without reports:read', async () => {
    await http()
      .get('/v1/dashboard')
      .set('Authorization', `Bearer ${financeToken}`)
      .expect(403);
  });

  it('marks the missing parts and keeps the rest when a service is down', async () => {
    // Exactly what the RpcClient rejects with, and a broken connection.
    transport.fail(
      SALES_CUSTOMERS_EXPOSURE_RPC,
      () => new Error('RPC request timeout after 2000ms (correlationId: abc)'),
    );
    transport.fail(
      INVENTORY_STOCK_BALANCES_LIST_RPC,
      () => new Error('Channel closed'),
    );

    const response = await http()
      .get('/v1/dashboard')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);

    expect(response.body.partial).toBe(true);
    expect(response.body.customers).toEqual({ ok: false, reason: 'timeout' });
    expect(response.body.stock).toEqual({ ok: false, reason: 'failed' });
    expect(response.body.suppliers.ok).toBe(true);
    expect(response.body.accounts.ok).toBe(true);
    expect(response.body.todaySales).toEqual({
      ok: true,
      data: { revenueBase: '1200000.00' },
    });
  });

  it('composes every part in parallel for the factory day', async () => {
    transport.heal();

    const response = await http()
      .get('/v1/dashboard')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);

    expect(response.body).toMatchObject({
      businessDate: DAY,
      baseCurrency: 'SYP',
      partial: false,
      customers: {
        ok: true,
        data: {
          totalExposureBase: '1500000.00',
          customers: 2,
          overLimit: 1,
          fxRate: '15000',
        },
      },
      suppliers: {
        ok: true,
        data: {
          payables: [{ currency: 'SYP', outstanding: '250000.00' }],
          buckets: [{ bucket: 'NOT_DUE', outstanding: '250000.00' }],
        },
      },
      stock: {
        ok: true,
        data: {
          items: 2,
          lowStock: 1,
          valueBase: '1750000.00',
          truncated: false,
        },
      },
      accounts: {
        ok: true,
        data: {
          accounts: [{ code: 'CASH-SYP', currency: 'SYP', balance: '400000.00' }],
          totals: [{ currency: 'SYP', balance: '400000.00' }],
          truncated: false,
        },
      },
      todaySales: { ok: true, data: { revenueBase: '1200000.00' } },
    });

    // Each owner was asked with the arguments the dashboard promises.
    expect(transport.last(SALES_CUSTOMERS_EXPOSURE_RPC)?.payload).toEqual({
      fxRate: '15000.000000',
    });
    expect(transport.last(PROCUREMENT_SUPPLIERS_OPEN_INVOICES_RPC)?.payload).toEqual({
      asOf: DAY,
    });
    expect(transport.last(INVENTORY_STOCK_BALANCES_LIST_RPC)?.payload).toMatchObject({
      permissions: ['costs:read'],
      limit: 100,
      offset: 0,
    });
    expect(transport.last(FINANCE_ACCOUNTS_LIST_RPC)?.payload).toMatchObject({
      isActive: true,
      limit: 100,
      offset: 0,
    });
    expect(transport.last(FINANCE_REPORTS_PROFIT_LOSS_RPC)?.payload).toEqual({
      from: DAY,
      to: DAY,
    });
  });

  it('serves the complete dashboard from the cache', async () => {
    const before = transport.calls.length;

    const response = await http()
      .get('/v1/dashboard')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);

    expect(response.body.partial).toBe(false);
    expect(transport.calls.length).toBe(before);
  });
});
