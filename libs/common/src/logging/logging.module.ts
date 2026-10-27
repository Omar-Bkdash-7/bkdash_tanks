import { Module, type DynamicModule } from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import { createLogger } from './logger.js';
import { PinoLoggerService } from './logger.service.js';
/** DI token for the process-wide pino logger instance. */
export const LOGGER = Symbol('bkdash.logger');

export interface LoggingModuleOptions {
  /** Reuse an already-created logger instance (e.g. created in main.ts). */
  logger?: PinoLogger;
  /** Fallback when no instance is provided. */
  level?: string;
  base?: Record<string, unknown>;
}

/**
 * Provides the pino logger (`LOGGER`) and the NestJS-facing
 * {@link PinoLoggerService}. Module is global so every service can inject the
 * logger.
 */
@Module({})
export class LoggingModule {
  static forRoot(options: LoggingModuleOptions = {}): DynamicModule {
    const loggerProvider = options.logger
      ? { provide: LOGGER, useValue: options.logger }
      : {
          provide: LOGGER,
          useFactory: () =>
            createLogger({ level: options.level, base: options.base }),
        };

    return {
      module: LoggingModule,
      global: true,
      providers: [
        loggerProvider,
        {
          provide: PinoLoggerService,
          useFactory: (logger: PinoLogger) => new PinoLoggerService(logger),
          inject: [LOGGER],
        },
      ],
      exports: [LOGGER, PinoLoggerService],
    };
  }
}

export { PinoLoggerService } from './logger.service.js';