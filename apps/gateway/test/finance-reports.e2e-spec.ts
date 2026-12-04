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
  createLogger,
  type AppConfig,
} from '@bkdash/common';
import {
  FINANCE_REPORTS_CASH_FLOW_RPC,
  FINANCE_REPORTS_EXPENSES_RPC,
  FINANCE_REPORTS_PROFIT_LOSS_RPC,
  FINANCE_REPORTS_TANK_COST_RPC,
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
 * M5.9.1's report routes (docs/tasks/m5.md): `/v1/reports/*` over real HTTP
 * with a fake domain transport. What the routes own is the permission
 * (`reports:read` and nothing less), the period they forward, and the short
 * cache in front of the RPC — so those are what this suite checks.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000c1';
const SID = '0190f0aa-0000-7000-8000-0000000000c2';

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

  reply(
    queue: string,
    handler: (payload: Record<string, unknown>) => unknown,
  ): void {
    this.replies.set(queue, handler);
  }

  async request<T = unknown>(
    _exchange: string,
    routingKey: string,
    payload: unknown,
  ): Promise<T> {
    const body = payload as Record<string, unknown>;
    this.calls.push({ queue: routingKey, payload: body });
    const handler = this.replies.get(routingKey);
    if (handler === undefined) {
      throw new Error(`no fake reply for ${routingKey}`);
    }
    return handler(body) as T;
  }

  count(queue: string): number {
    return this.calls.filter((call) => call.queue === queue).length;
  }
}

describe('gateway finance reports (e2e)', () => {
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
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());
  const period = 'from=2026-11-01&to=2026-11-30';

  it('needs a token on every report', async () => {
    await http().get(`/v1/reports/profit-loss?${period}`).expect(401);
  });

  it('refuses a reader without reports:read', async () => {
    await http()
      .get(`/v1/reports/profit-loss?${period}`)
      .set('Authorization', `Bearer ${financeToken}`)
      .expect(403);
  });

  it('rejects a period that ends before it starts', async () => {
    await http()
      .get('/v1/reports/profit-loss?from=2026-11-30&to=2026-11-01')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(400);
  });

  it('answers the profit and loss and forwards the period', async () => {
    transport.reply(FINANCE_REPORTS_PROFIT_LOSS_RPC, () => ({
      ok: true,
      from: '2026-11-01',
      to: '2026-11-30',
      baseCurrency: 'SYP',
      revenue: '1000000.00',
      returns: '100000.00',
      costOfGoodsSold: '600000.00',
      grossProfit: '300000.00',
      expenses: '200000.00',
      wages: '300000.00',
      netProfit: '-200000.00',
    }));

    const response = await http()
      .get(`/v1/reports/profit-loss?${period}`)
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);

    expect(response.body).toMatchObject({
      grossProfit: '300000.00',
      netProfit: '-200000.00',
    });
    expect(transport.calls.at(-1)).toEqual({
      queue: FINANCE_REPORTS_PROFIT_LOSS_RPC,
      payload: { from: '2026-11-01', to: '2026-11-30' },
    });
  });

  it('serves the same period from the cache and calls again for another', async () => {
    // The reply above is already cached: no second RPC for the same period.
    expect(transport.count(FINANCE_REPORTS_PROFIT_LOSS_RPC)).toBe(1);

    await http()
      .get(`/v1/reports/profit-loss?${period}`)
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);
    expect(transport.count(FINANCE_REPORTS_PROFIT_LOSS_RPC)).toBe(1);

    // A different period is a different key, so it is computed.
    await http()
      .get('/v1/reports/profit-loss?from=2026-11-01&to=2026-12-31')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);
    expect(transport.count(FINANCE_REPORTS_PROFIT_LOSS_RPC)).toBe(2);
  });

  it('answers the cash flow, the expenses and the tank cost', async () => {
    transport.reply(FINANCE_REPORTS_CASH_FLOW_RPC, () => ({
      ok: true,
      from: '2026-11-01',
      to: '2026-11-30',
      baseCurrency: 'SYP',
      accounts: [
        {
          accountId: '0190f0aa-0000-7000-8000-0000000000d1',
          code: 'CASH-SYP',
          name: 'Cash SYP',
          type: 'CASH',
          currency: 'SYP',
          openingBalance: '100000.00',
          inflow: '500000.00',
          outflow: '-500000.00',
          net: '0.00',
          netBase: '0.00',
          closingBalance: '100000.00',
        },
      ],
      currencies: [
        { currency: 'SYP', inflow: '500000.00', outflow: '-500000.00', net: '0.00' },
      ],
      netBase: '0.00',
    }));
    transport.reply(FINANCE_REPORTS_EXPENSES_RPC, () => ({
      ok: true,
      from: '2026-11-01',
      to: '2026-11-30',
      baseCurrency: 'SYP',
      rows: [
        {
          code: 'RENT',
          name: 'Rent',
          categoryId: '0190f0aa-0000-7000-8000-0000000000d2',
          amountBase: '200000.00',
        },
      ],
      totalBase: '200000.00',
    }));
    transport.reply(FINANCE_REPORTS_TANK_COST_RPC, () => ({
      ok: true,
      from: '2026-11-01',
      to: '2026-11-30',
      baseCurrency: 'SYP',
      rows: [
        {
          itemId: '0190f0aa-0000-7000-8000-0000000000d3',
          goodUnits: '100',
          materialsBase: '600000.00',
          fuelBase: '100000.00',
          wagesBase: '200000.00',
          totalBase: '900000.00',
          unitCostBase: '9000.000000',
        },
      ],
      totals: {
        goodUnits: '100',
        materialsBase: '600000.00',
        fuelBase: '100000.00',
        wagesBase: '200000.00',
        totalBase: '900000.00',
      },
    }));

    const cash = await http()
      .get(`/v1/reports/cash-flow?${period}`)
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);
    expect(cash.body.accounts).toHaveLength(1);

    const expenses = await http()
      .get(`/v1/reports/expenses?${period}`)
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);
    expect(expenses.body.totalBase).toBe('200000.00');

    const tank = await http()
      .get(`/v1/reports/tank-cost?${period}`)
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(200);
    expect(tank.body.totals.totalBase).toBe('900000.00');
  });
});
