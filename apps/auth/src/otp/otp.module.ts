import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import { LOGGER } from '@bkdash/common';
import { RedisOtpStore } from './redis-otp.store.js';
import { OtpService } from './otp.service.js';
import { OTP_CONFIG, OTP_REDIS_URL, OTP_STORE } from './otp.tokens.js';
import type { OtpConfig } from '../config/otp.config.js';
import type { OtpStore } from './otp.store.js';

export interface OtpModuleOptions {
  /** Validated OTP policy (see `loadOtpConfig`). */
  config: OtpConfig;
  /**
   * Redis URL, e.g. `AUTH_REDIS_URL`. Required unless a `store` is supplied.
   */
  redisUrl?: string;
  /**
   * Storage override for hosts that do not want a Redis connection (tests
   * with the in-memory fake). Takes precedence over `redisUrl`.
   */
  store?: OtpStore;
}

/**
 * Global provider of `OtpService` — RPC/HTTP consumers (M1.4) inject it
 * directly without importing the module. Wiring is intentionally minimal
 * until M1.4 fixes the exact runtime shape.
 */
@Module({})
export class OtpModule {
  static forRoot(options: OtpModuleOptions): DynamicModule {
    if (!options.store && !options.redisUrl) {
      throw new Error('OtpModule.forRoot requires a redisUrl or an explicit store');
    }

    const serviceProvider: Provider = {
      provide: OtpService,
      useFactory: (config: OtpConfig, store: OtpStore, logger?: PinoLogger) =>
        new OtpService({
          config,
          store,
          ...(logger ? { logger } : {}),
        }),
      inject: [OTP_CONFIG, OTP_STORE, { token: LOGGER, optional: true }],
    };

    if (options.store) {
      return {
        module: OtpModule,
        global: true,
        providers: [
          { provide: OTP_CONFIG, useValue: options.config },
          { provide: OTP_STORE, useValue: options.store },
          serviceProvider,
        ],
        // The RPC runner (M1.4) reads the policy to size the command TTL.
        exports: [OtpService, OTP_CONFIG],
      };
    }

    return {
      module: OtpModule,
      global: true,
      providers: [
        { provide: OTP_CONFIG, useValue: options.config },
        { provide: OTP_REDIS_URL, useValue: options.redisUrl },
        {
          // The store logs nothing without a logger, and the module used to
          // build it with none: `otp.redis.connection_error` never reached a
          // log sink, so a dying connection was silent until a request failed.
          provide: RedisOtpStore,
          useFactory: (url: string, logger?: PinoLogger) =>
            new RedisOtpStore({ url, ...(logger ? { logger } : {}) }),
          inject: [OTP_REDIS_URL, { token: LOGGER, optional: true }],
        },
        { provide: OTP_STORE, useExisting: RedisOtpStore },
        serviceProvider,
      ],
      exports: [OtpService, RedisOtpStore, OTP_CONFIG],
    };
  }
}

export { OtpService, type OtpIssueOutcome, type OtpVerifyOutcome } from './otp.service.js';
export {
  assertOtpPurpose,
  buildOtpKeys,
  identityHash,
  OTP_PURPOSES,
  type OtpKeys,
  type OtpLogger,
  type OtpPurpose,
  type OtpRecord,
  type OtpStore,
} from './otp.store.js';
export { RedisOtpStore } from './redis-otp.store.js';
export { OTP_CONFIG, OTP_REDIS_URL, OTP_STORE } from './otp.tokens.js';
export { loadOtpConfig, type OtpConfig } from '../config/otp.config.js';
