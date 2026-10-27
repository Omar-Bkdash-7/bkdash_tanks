import {
  MiddlewareConsumer,
  Module,
  NestModule,
  type DynamicModule,
} from '@nestjs/common';
import type { Logger as PinoLogger } from 'pino';
import {
  CorrelationIdMiddleware,
  ConfigModule,
  HealthModule,
  LoggingModule,
  type AppConfig,
} from '@bkdash/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';

@Module({})
export class AppModule implements NestModule {
  /**
   * `main.ts` validates the environment first and shares the same validated
   * config and logger instance with the framework.
   */
  static forRoot(options: { config: AppConfig; logger: PinoLogger }): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({ config: options.config }),
        LoggingModule.forRoot({ logger: options.logger }),
        // No readiness indicators registered by default
        // (docs/design/16-libs.md): an app opts in by passing its own here.
        HealthModule.forRoot(),
      ],
      controllers: [AppController],
      providers: [AppService],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
