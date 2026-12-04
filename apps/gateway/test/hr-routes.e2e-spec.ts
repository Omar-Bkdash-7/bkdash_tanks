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
  HR_ATTENDANCE_LIST_RPC,
  HR_PAYROLL_ITEMS_PAY_RPC,
  HR_PAYROLL_PERIODS_APPROVE_RPC,
  HR_WORKERS_CREATE_RPC,
  HR_WORKERS_LIST_RPC,
} from '@bkdash/contracts';

import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import { configureGatewayApp } from '../src/gateway.setup.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import { RATE_DEVIATION_HEADER } from '../src/finance/rate-deviation.interceptor.js';
import { ExchangeRateCache } from '../src/finance/exchange-rates.js';
import { EXCHANGE_RATES } from '../src/tokens.js';
import type { DomainRpcTransport } from '../src/domain/domain-rpc.client.js';

/**
 * M5.4's hr routes (docs/tasks/m5.md): `/v1/workers`, `/v1/attendance`,
 * `/v1/wage-adjustments` and `/v1/payroll`, exercised over real HTTP with a
 * FAKE domain transport — the routes' job is the contract, the guard and the
 * refusal mapping, and each of those is visible without a broker.
 *
 * The permissions are the milestone: reading is `hr:read`, recording is
 * `hr:write`, approving a payroll is `payroll:approve`, paying an item is
 * `payroll:pay` — the person who prepares a payroll must not be the one who
 * releases the money.
 */

const KID = 'e2e-key-1';
const ISSUER = 'bkdash-auth';
const SUB = '0190f0aa-0000-7000-8000-0000000000a1';
const SID = '0190f0aa-0000-7000-8000-0000000000b1';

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

/** Answers by queue; anything unregistered fails the test loudly. */
class FakeTransport implements DomainRpcTransport {
  readonly calls: Call[] = [];
  readonly replies = new Map<string, (payload: Record<string, unknown>) => unknown>();

  reply(queue: string, handler: (payload: Record<string, unknown>) => unknown): void {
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

describe('gateway hr routes (e2e)', () => {
  let gateway: INestApplication<App>;
  let signingKey: ReturnType<typeof createPrivateKey>;
  let readerToken: string;
  let writerToken: string;
  let approverToken: string;
  let payerToken: string;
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

    readerToken = await mint(['hr:read']);
    writerToken = await mint(['hr:read', 'hr:write']);
    approverToken = await mint(['hr:read', 'payroll:approve']);
    payerToken = await mint(['payroll:pay']);
  }, 30_000);

  afterAll(async () => {
    await gateway?.close();
  });

  const http = () => request(gateway.getHttpServer());

  it('needs a token for every hr route', async () => {
    await http().get('/v1/workers').expect(401);
    await http().post('/v1/payroll/00000000-0000-4000-8000-000000000000/approve').expect(401);
  });

  it('lists workers with hr:read and forwards the filters', async () => {
    transport.reply(HR_WORKERS_LIST_RPC, () => ({
      ok: true,
      workers: [],
      total: 0,
      limit: 50,
      offset: 0,
    }));

    const response = await http()
      .get('/v1/workers?search=ali&status=ACTIVE&limit=25')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(response.body).toMatchObject({ total: 0, limit: 50, offset: 0 });
    const call = transport.calls.at(-1);
    expect(call?.queue).toBe(HR_WORKERS_LIST_RPC);
    expect(call?.payload).toMatchObject({
      search: 'ali',
      status: 'ACTIVE',
      limit: 25,
      offset: 0,
    });
  });

  it('creates a worker with the actor from the verified token', async () => {
    transport.reply(HR_WORKERS_CREATE_RPC, () => ({
      ok: true,
      worker: {
        workerId: '0190f0aa-0000-7000-8000-0000000000a2',
        code: 'W-1',
        fullName: 'Ali',
        phone: null,
        jobTitle: null,
        hireDate: null,
        terminationDate: null,
        status: 'ACTIVE',
        payType: 'DAILY',
        payCurrency: 'SYP',
        notes: null,
        createdAt: '2026-11-21T10:00:00.000Z',
        updatedAt: '2026-11-21T10:00:00.000Z',
      },
    }));

    const response = await http()
      .post('/v1/workers')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ code: 'W-1', fullName: 'Ali', payType: 'DAILY', payCurrency: 'SYP' })
      .expect(201);

    expect(response.body.worker.code).toBe('W-1');
    expect(transport.calls.at(-1)?.payload).toMatchObject({
      actor: { userId: SUB },
    });
  });

  it('refuses to create a worker without hr:write', async () => {
    await http()
      .post('/v1/workers')
      .set('Authorization', `Bearer ${readerToken}`)
      .send({ code: 'W-2', fullName: 'Sara', payType: 'DAILY', payCurrency: 'SYP' })
      .expect(403);
  });

  it('maps an already-recorded attendance day to 409', async () => {
    transport.reply('hr.attendance.record', () => ({
      ok: false,
      reason: 'duplicate_record',
    }));

    await http()
      .post('/v1/attendance')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        workerId: '0190f0aa-0000-7000-8000-0000000000a3',
        workDate: '2026-11-02',
        status: 'PRESENT',
      })
      .expect(409);
  });

  it('forwards the attendance filters', async () => {
    transport.reply(HR_ATTENDANCE_LIST_RPC, () => ({
      ok: true,
      records: [],
      total: 0,
      limit: 100,
      offset: 0,
    }));

    await http()
      .get('/v1/attendance?from=2026-11-01&to=2026-11-30&status=PRESENT')
      .set('Authorization', `Bearer ${readerToken}`)
      .expect(200);

    expect(transport.calls.at(-1)?.payload).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-30',
      status: 'PRESENT',
      limit: 100,
    });
  });

  it('separates approving a payroll from preparing it', async () => {
    transport.reply(HR_PAYROLL_PERIODS_APPROVE_RPC, () => ({
      ok: false,
      reason: 'not_calculated',
    }));

    const periodId = '0190f0aa-0000-7000-8000-0000000000a4';

    // hr:write is not payroll:approve.
    await http()
      .post(`/v1/payroll/${periodId}/approve`)
      .set('Authorization', `Bearer ${writerToken}`)
      .expect(403);

    // payroll:approve reaches the service, and its refusal is a 409.
    await http()
      .post(`/v1/payroll/${periodId}/approve`)
      .set('Authorization', `Bearer ${approverToken}`)
      .expect(409);
    expect(transport.calls.at(-1)).toMatchObject({
      queue: HR_PAYROLL_PERIODS_APPROVE_RPC,
      payload: { periodId, actor: { userId: SUB } },
    });
  });

  it('warns when a document rate deviates from the official one', async () => {
    // M5.6: the cache the finance consumer fills; the gateway only reads it.
    rateCache.setBaseCurrency('SYP');
    rateCache.set('USD', '14500');
    rateCache.set('EUR', '12000');
    transport.reply('hr.adjustments.create', () => ({
      ok: false,
      reason: 'unknown_worker',
    }));

    const warned = await http()
      .post('/v1/wage-adjustments')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        workerId: '0190f0aa-0000-7000-8000-0000000000a9',
        kind: 'BONUS',
        amount: '10',
        currency: 'USD',
        // 16000 against an official 14500: 10.34%, beyond the 5% default.
        fxRate: '16000',
        businessDate: '2026-11-20',
      })
      .expect(422);
    expect(warned.headers[RATE_DEVIATION_HEADER.toLowerCase()]).toContain(
      '10.34% off',
    );

    // Within the 5% limit: the same route, no header.
    const quiet = await http()
      .post('/v1/wage-adjustments')
      .set('Authorization', `Bearer ${writerToken}`)
      .send({
        workerId: '0190f0aa-0000-7000-8000-0000000000a9',
        kind: 'BONUS',
        amount: '10',
        currency: 'USD',
        fxRate: '14600',
        businessDate: '2026-11-20',
      })
      .expect(422);
    expect(quiet.headers[RATE_DEVIATION_HEADER.toLowerCase()]).toBeUndefined();
  });

  it('pays an item with payroll:pay and maps a repeat to 409', async () => {
    const itemId = '0190f0aa-0000-7000-8000-0000000000a5';
    transport.reply(HR_PAYROLL_ITEMS_PAY_RPC, () => ({
      ok: false,
      reason: 'already_paid',
    }));

    // The preparer cannot release the money.
    await http()
      .post(`/v1/payroll/items/${itemId}/pay`)
      .set('Authorization', `Bearer ${writerToken}`)
      .send({ method: 'CASH' })
      .expect(403);

    await http()
      .post(`/v1/payroll/items/${itemId}/pay`)
      .set('Authorization', `Bearer ${payerToken}`)
      .send({ method: 'BANK_TRANSFER', reference: 'TRX-9' })
      .expect(409);

    expect(transport.calls.at(-1)).toMatchObject({
      queue: HR_PAYROLL_ITEMS_PAY_RPC,
      payload: {
        itemId,
        method: 'BANK_TRANSFER',
        reference: 'TRX-9',
        actor: { userId: SUB },
      },
    });
  });
});
