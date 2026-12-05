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
  FINANCE_ACCOUNTS_LIST_RPC,
  FINANCE_CATEGORIES_LIST_RPC,
  FINANCE_EXPENSES_CREATE_RPC,
  FINANCE_EXPENSES_LIST_RPC,
  FINANCE_EXCHANGE_RATES_CURRENT_RPC,
  FINANCE_EXCHANGE_RATES_HISTORY_RPC,
  FINANCE_TRANSFERS_CREATE_RPC,
  FINANCE_TRANSFERS_GET_RPC,
  FINANCE_TRANSFERS_LIST_RPC,
} from '@bkdash/contracts';

import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { ExchangeRateCache } from '../src/finance/exchange-rates.js';
import { EXCHANGE_RATES } from '../src/tokens.js';
import type { DomainRpcTransport } from '../src/domain/domain-rpc.client.js';

/**
 * The finance ledger surface M5.10's scenario drives over HTTP:
 * `/v1/accounts`, `/v1/expense-categories`, `/v1/expenses` and
 * `/v1/transfers`, over a FAKE domain transport like the hr route spec — the
 * routes' job is the contract, the guard and the refusal mapping.
 *
 * Reading the books is `finance:read`; recording an expense or moving money
 * between accounts is `finance:write`.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000c1';
const SID = '0190f0aa-0000-7000-8000-0000000000d1';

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
}

const ACCOUNT_ID = '0190f0aa-0000-7000-8000-0000000000c2';
const USD_ACCOUNT_ID = '0190f0aa-0000-7000-8000-0000000000c3';
const CATEGORY_ID = '0190f0aa-0000-7000-8000-0000000000c4';
const EXPENSE_ID = '0190f0aa-0000-7000-8000-0000000000c5';
const TRANSFER_ID = '0190f0aa-0000-7000-8000-0000000000c6';
const RATE_ID = '0190f0aa-0000-7000-8000-0000000000c7';

const account = {
  accountId: ACCOUNT_ID,
  code: 'CASH-SYP',
  name: 'Cashbox SYP',
  type: 'CASH',
  currency: 'SYP',
  openingBalance: '0.00',
  openingDate: '2026-11-22',
  isDefault: true,
  isActive: true,
  balance: '400.00',
  createdAt: '2026-11-22T08:00:00.000Z',
  updatedAt: '2026-11-22T08:00:00.000Z',
};

const expense = {
  expenseId: EXPENSE_ID,
  docNo: 'EXP-2026-000001',
  categoryId: CATEGORY_ID,
  accountId: ACCOUNT_ID,
  description: 'Shop rent',
  payee: null,
  amount: '200000.00',
  currency: 'SYP',
  fxRate: '1.000000',
  amountBase: '200000.00',
  expenseDate: '2026-11-22',
  reference: null,
  equipmentId: null,
  status: 'CONFIRMED',
  voidedAt: null,
  createdAt: '2026-11-22T08:05:00.000Z',
};

const transfer = {
  transferId: TRANSFER_ID,  docNo: 'TRF-2026-000001',
  fromAccountId: USD_ACCOUNT_ID,
  toAccountId: ACCOUNT_ID,
  fromCurrency: 'USD',
  toCurrency: 'SYP',
  fromAmount: '100.00',
  toAmount: '1500000.00',
  fxRate: '15000.000000',
  transferDate: '2026-11-22',
  status: 'CONFIRMED',
  note: null,
  voidedAt: null,
  createdAt: '2026-11-22T08:10:00.000Z',
};

const rateSnapshot = {
  currency: 'USD',
  rate: '15000',
  effectiveAt: '2026-12-01T00:00:00.000Z',
};

const rateHistoryRow = { ...rateSnapshot, id: RATE_ID };

describe('gateway finance ledger routes (e2e)', () => {
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let readerToken: string;
  let writerToken: string;
  let reportsToken: string;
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
      .compile();

    gateway = moduleRef.createNestApplication();
    gateway.useGlobalFilters(new AllExceptionsFilter(logger));
    configureGatewayApp(gateway, auth.cors);
    await gateway.init();

    readerToken = await mint(['finance:read']);
    writerToken = await mint(['finance:read', 'finance:write']);
    reportsToken = await mint(['reports:read']);
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());

  it('needs a token on the books and the writes', async () => {
    await http().get('/v1/accounts').expect(401);
    await http().post('/v1/expenses').expect(401);
    await http().post('/v1/transfers').expect(401);
  });

  it('refuses the books to a reports reader without finance:read', async () => {
    await http()
      .get('/v1/accounts')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(403);
    await http()
      .get('/v1/expense-categories')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(403);
  });

  it('lists the accounts with finance:read and forwards the filters', async () => {
    transport.reply(FINANCE_ACCOUNTS_LIST_RPC, () => ({
      ok: true,
      accounts: [account],
      total: 1,
      limit: 100,
      offset: 0,
    }));

    const response = await http()
      .get('/v1/accounts?currency=SYP&type=CASH&isActive=true')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body.accounts[0]).toMatchObject({ code: 'CASH-SYP' });
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      currency: 'SYP',
      type: 'CASH',
      isActive: true,
      limit: 100,
      offset: 0,
    });
  });

  // P0.6: both lists existed in finance, with no way for the app to ask.
  it('lists the expenses with finance:read and forwards the filters', async () => {
    transport.reply(FINANCE_EXPENSES_LIST_RPC, () => ({
      ok: true,
      expenses: [expense],
      total: 1,
      limit: 50,
      offset: 0,
    }));

    const response = await http()
      .get('/v1/expenses?status=CONFIRMED&categoryId=' + CATEGORY_ID + '&limit=20&offset=10')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body.expenses).toHaveLength(1);
    expect(response.body.total).toBe(1);
    expect(response.body.ok).toBeUndefined();
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      status: 'CONFIRMED',
      categoryId: CATEGORY_ID,
      limit: 20,
      offset: 10,
    });
  });

  it('lists the transfers with finance:read, newest first by request', async () => {
    transport.reply(FINANCE_TRANSFERS_LIST_RPC, () => ({
      ok: true,
      transfers: [transfer],
      total: 1,
      limit: 50,
      offset: 0,
    }));

    const response = await http()
      .get(`/v1/transfers?fromAccountId=${transfer.fromAccountId}&status=CONFIRMED&limit=20&offset=5`)
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body.transfers).toHaveLength(1);
    expect(response.body.total).toBe(1);
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      fromAccountId: transfer.fromAccountId,
      status: 'CONFIRMED',
      limit: 20,
      offset: 5,
    });
  });

  it('reads the exchange-rate log with finance:read and forwards the keyset page', async () => {
    transport.reply(FINANCE_EXCHANGE_RATES_HISTORY_RPC, () => ({
      ok: true,
      baseCurrency: 'SYP',
      rates: [rateHistoryRow],
      nextCursor: 'opaque-cursor',
    }));

    const response = await http()
      .get('/v1/exchange-rates/history?currency=USD&limit=1')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body.baseCurrency).toBe('SYP');
    expect(response.body.rates).toEqual([rateHistoryRow]);
    expect(response.body.nextCursor).toBe('opaque-cursor');
    expect(response.body.ok).toBeUndefined();
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      currency: 'USD',
      limit: 1,
    });
  });

  it('refuses a reversed range or a foreign cursor before calling finance', async () => {
    const callsBefore = transport.calls.length;

    await http()
      .get(
        '/v1/exchange-rates/history?from=2026-12-02T00:00:00.000Z&to=2026-12-01T00:00:00.000Z',
      )
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(400);

    await http()
      .get('/v1/exchange-rates/history?cursor=not-a-cursor')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(400);

    await http()
      .get('/v1/exchange-rates/history')
      .set('Authorization', `Bearer ${reportsToken}`)
      .expect(403);

    expect(transport.calls.length).toBe(callsBefore);
  });

  it('serves /current as the same answer as the collection path', async () => {
    transport.reply(FINANCE_EXCHANGE_RATES_CURRENT_RPC, () => ({
      ok: true,
      baseCurrency: 'SYP',
      rates: [rateSnapshot],
    }));

    const collection = await http()
      .get('/v1/exchange-rates')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);
    const alias = await http()
      .get('/v1/exchange-rates/current')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(alias.body).toEqual(collection.body);
    expect(alias.body.rates).toEqual([rateSnapshot]);
  });

  it('lists the categories the expense form needs', async () => {
    transport.reply(FINANCE_CATEGORIES_LIST_RPC, () => ({
      ok: true,
      categories: [
        {
          categoryId: CATEGORY_ID,
          code: 'RENT',
          name: 'Rent',
          nameEn: 'Rent',
          sortOrder: 10,
          isActive: true,
          createdAt: '2026-11-22T08:00:00.000Z',
          updatedAt: '2026-11-22T08:00:00.000Z',
        },
      ],
      total: 1,
      limit: 100,
      offset: 0,
    }));

    const response = await http()
      .get('/v1/expense-categories')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body.categories[0].code).toBe('RENT');
  });

  it('records an expense with the actor and posts no arithmetic of its own', async () => {
    transport.reply(FINANCE_EXPENSES_CREATE_RPC, () => ({
      ok: true,
      expense,
    }));

    const response = await http()
      .post('/v1/expenses')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        categoryId: CATEGORY_ID,
        accountId: ACCOUNT_ID,
        description: 'Shop rent',
        amount: '200000',
        currency: 'SYP',
        expenseDate: '2026-11-22',
      })
      .expect(201);

    expect(response.body.expense).toMatchObject({ amount: '200000.00' });
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      categoryId: CATEGORY_ID,
      amount: '200000',
      fxRate: '1',
      actor: { userId: SUB },
    });
  });

  it('refuses a write to a finance reader, and a mismatched currency as 422', async () => {
    await http()
      .post('/v1/expenses')
      .set('Authorization', `Bearer ${readerToken}`)
      .send({
        categoryId: CATEGORY_ID,
        accountId: ACCOUNT_ID,
        description: 'Shop rent',
        amount: '200000',
        currency: 'SYP',
        expenseDate: '2026-11-22',
      })
      .expect(403);

    transport.reply(FINANCE_EXPENSES_CREATE_RPC, () => ({
      ok: false,
      reason: 'currency_mismatch',
    }));

    await http()
      .post('/v1/expenses')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        categoryId: CATEGORY_ID,
        accountId: ACCOUNT_ID,
        description: 'Shop rent',
        amount: '200000',
        currency: 'USD',
        expenseDate: '2026-11-22',
      })
      .expect(422);
  });

  it('exchanges 100 USD for 1,500,000 SYP through one transfer', async () => {
    transport.reply(FINANCE_TRANSFERS_CREATE_RPC, () => ({
      ok: true,
      transfer,
    }));
    transport.reply(FINANCE_TRANSFERS_GET_RPC, () => ({
      ok: true,
      transfer,
    }));

    const created = await http()
      .post('/v1/transfers')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        fromAccountId: USD_ACCOUNT_ID,
        toAccountId: ACCOUNT_ID,
        fromAmount: '100',
        fxRate: '15000',
        transferDate: '2026-11-22',
      })
      .expect(201);

    expect(created.body.transfer).toMatchObject({
      fromCurrency: 'USD',
      toCurrency: 'SYP',
      fromAmount: '100.00',
      toAmount: '1500000.00',
    });
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      fromAccountId: USD_ACCOUNT_ID,
      fxRate: '15000',
      actor: { userId: SUB },
    });

    const read = await http()
      .get(`/v1/transfers/${TRANSFER_ID}`)
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);
    expect(read.body.transfer.transferId).toBe(TRANSFER_ID);
  });
});
