import { Module, type DynamicModule } from '@nestjs/common';
import { HealthIndicatorService, TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health.controller.js';
import { ShutdownState } from './shutdown.js';
import {
  READINESS_INDICATORS,
  type ReadinessIndicator,
} from './readiness.js';
import { PostgresHealthIndicator } from './indicators/postgres.health-indicator.js';
import { RabbitMqHealthIndicator } from './indicators/rabbitmq.health-indicator.js';
import { RedisHealthIndicator } from './indicators/redis.health-indicator.js';

export interface HealthModuleOptions {
  /**
   * Readiness indicators this app registers (Postgres, RabbitMQ and Redis
   * indicators are provided by @bkdash/common). None are registered by
   * default.
   */
  indicators?: ReadinessIndicator[];
  /** `postgresql://…` — makes a lost database fail `/health/ready`. */
  postgres?: string;
  /** `amqp://…` — makes a lost broker fail `/health/ready`. */
  rabbitmq?: string;
  /** `redis://…` — makes a lost Redis fail `/health/ready`. */
  redis?: string;
}

/**
 * Exposes `/health/live` and `/health/ready` (docs/design/16-libs.md).
 *
 * ```ts
 * HealthModule.forRoot({ postgres: databaseUrl, rabbitmq: amqpUrl })
 * ```
 *
 * Every registered indicator is a dependency the pod cannot serve without: a
 * stopped database or broker turns readiness into a 503 and Kubernetes stops
 * routing to the pod until it recovers. The indicators open their own
 * connections, so they check the dependency rather than a cached socket.
 */
@Module({})
export class HealthModule {
  static forRoot(options: HealthModuleOptions = {}): DynamicModule {
    return {
      module: HealthModule,
      imports: [TerminusModule],
      providers: [
        ShutdownState,
        {
          provide: READINESS_INDICATORS,
          inject: [HealthIndicatorService],
          useFactory: (
            service: HealthIndicatorService,
          ): ReadinessIndicator[] => [
            ...(options.indicators ?? []),
            ...(options.postgres
              ? [new PostgresHealthIndicator(service, options.postgres)]
              : []),
            ...(options.rabbitmq
              ? [new RabbitMqHealthIndicator(service, options.rabbitmq)]
              : []),
            ...(options.redis
              ? [new RedisHealthIndicator(service, options.redis)]
              : []),
          ],
        },
      ],
      controllers: [HealthController],
      exports: [READINESS_INDICATORS],
    };
  }
}
