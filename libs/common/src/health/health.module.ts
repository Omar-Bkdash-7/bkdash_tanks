import { Module, type DynamicModule } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health.controller.js';
import {
  READINESS_INDICATORS,
  type ReadinessIndicator,
} from './readiness.js';

export interface HealthModuleOptions {
  /**
   * Readiness indicators this app registers (Postgres, RabbitMQ and Redis
   * indicators are provided by @bkdash/common). None are registered by default.
   */
  indicators?: ReadinessIndicator[];
}

/**
 * Exposes `/health/live` and `/health/ready` (docs/design/16-libs.md).
 *
 * ```ts
 * HealthModule.forRoot({
 *   indicators: [new PostgresHealthIndicator(databaseUrl)],
 * })
 * ```
 */
@Module({})
export class HealthModule {
  static forRoot(options: HealthModuleOptions = {}): DynamicModule {
    return {
      module: HealthModule,
      imports: [TerminusModule],
      providers: [
        { provide: READINESS_INDICATORS, useValue: options.indicators ?? [] },
      ],
      controllers: [HealthController],
      exports: [READINESS_INDICATORS],
    };
  }
}
