import type { HealthIndicatorResult } from '@nestjs/terminus';

/**
 * A readiness indicator. Implementations are provided by this library
 * (Postgres, RabbitMQ, Redis); an app registers the ones it wants —
 * by default none is registered (docs/design/16-libs.md).
 */
export interface ReadinessIndicator {
  /** Short key under which the result appears in the health payload. */
  readonly key: string;
  check(): PromiseLike<HealthIndicatorResult>;
}

/** DI token carrying the app-selected readiness indicators. */
export const READINESS_INDICATORS = Symbol('bkdash.health.readiness-indicators');

/** DI token for the shared Terminus HealthIndicatorService instance. */
export { HealthIndicatorService } from '@nestjs/terminus';
