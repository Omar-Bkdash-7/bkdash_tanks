import {
  MiddlewareConsumer,
  Module,
  NestModule,
  type DynamicModule,
  type Provider,
} from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import {
  CorrelationIdMiddleware,
  ConfigModule,
  HealthModule,
  LoggingModule,
  MetricsModule,
  type AppConfig,
} from '@bkdash/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import type { AuthRuntimeConfig } from './config/auth.config.js';
import { OtpModule, type OtpStore } from './otp/otp.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import {
  RedisRateLimitStore,
} from './ratelimit/redis-rate-limit.store.js';
import type { AuthRateLimitStore } from './ratelimit/rate-limit.store.js';
import {
  RATE_LIMIT_CONFIG,
  RATE_LIMIT_STORE,
} from './ratelimit/rate-limit.tokens.js';
import {
  AUTH_RPC_RABBIT_URL,
  AuthRpcRunner,
  REFRESH_CONFIG,
  TOKEN_SERVICE,
} from './rpc/auth-rpc.runner.js';
import { TokenService } from './token/token.service.js';

/**
 * The auth app (docs/tasks/m1.md M1.4). `main.ts` validates the environment
 * first and shares the same validated configs and logger with the framework
 * (the M0.6 opt-in pattern): the M1.4 runtime — Prisma ledger, Redis-backed
 * OTP service, RS256 JWT mint and the `auth.otp.*` RPC queues — is provided
 * ONLY when its environment is passed, so bare boots (the generated e2e,
 * unit tests) keep working without any of it.
 */
@Module({})
export class AppModule implements NestModule {
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    /** Validated by `loadAuthRuntimeConfig` (absent in bare boots). */
    auth?: AuthRuntimeConfig;
    /** Overrides `DATABASE_URL` for the ledger (Testcontainers). */
    prismaUrl?: string;
    /** Storage override for the OTP store (tests without a Redis). */
    otpStore?: OtpStore;
    /** Storage override for the M1.8 rate limiter (tests without a Redis). */
    rateLimitStore?: AuthRateLimitStore;
  }): DynamicModule {
    const redisUrl = process.env['AUTH_REDIS_URL'];
    const imports: DynamicModule[] = [
      ConfigModule.forRoot({ config: options.config }),
      LoggingModule.forRoot({ logger: options.logger }),
      // M6.9: GET /metrics and the request counter.
      MetricsModule.forRoot(options.prismaUrl ? { postgresUrl: options.prismaUrl } : {}),
      // Readiness follows the dependencies the pod actually serves from
      // (M6.2): a stopped database, broker or Redis turns /health/ready into
      // a 503 — auth cannot mint, verify or limit a login without them.
      HealthModule.forRoot({
        ...(options.prismaUrl ? { postgres: options.prismaUrl } : {}),
        ...(options.auth?.rabbitUrl
          ? { rabbitmq: options.auth.rabbitUrl }
          : {}),
        ...(redisUrl ? { redis: redisUrl } : {}),
      }),
    ];
    const providers: Provider[] = [AppService];

    if (options.auth) {
      imports.push(
        PrismaModule.forRoot({ url: options.prismaUrl }),
        OtpModule.forRoot({
          config: options.auth.otp,
          ...(options.otpStore
            ? { store: options.otpStore }
            : { redisUrl: process.env['AUTH_REDIS_URL'] }),
        }),
      );
      // M1.8: the per-identity rate limiter rides the SAME Redis the OTP
      // store uses. An explicit override wins (tests); otherwise the
      // mandatory AUTH_REDIS_URL backs it; with neither (a test boot that
      // overrides the OTP store only) the limiter stays OFF — the runner
      // injects it optionally and the flows run unlimited.
      const rateLimitStore: AuthRateLimitStore | undefined =
        options.rateLimitStore ??
        (redisUrl ? new RedisRateLimitStore({ url: redisUrl }) : undefined);
      const tokenProvider: Provider = {
        provide: TOKEN_SERVICE,
        useValue: new TokenService(options.auth.jwt),
      };
      providers.push(
        tokenProvider,
        { provide: REFRESH_CONFIG, useValue: options.auth.refresh },
        {
          provide: RATE_LIMIT_CONFIG,
          useValue: options.auth.rateLimit,
        },
        { provide: RATE_LIMIT_STORE, useValue: rateLimitStore },
        { provide: AUTH_RPC_RABBIT_URL, useValue: options.auth.rabbitUrl },
        AuthRpcRunner,
      );
    }

    return {
      module: AppModule,
      imports,
      controllers: [AppController],
      providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
