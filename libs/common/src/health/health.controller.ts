import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import {
  READINESS_INDICATORS,
  type ReadinessIndicator,
} from './readiness.js';
import { ShutdownState } from './shutdown.js';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    @Inject(READINESS_INDICATORS)
    private readonly indicators: ReadinessIndicator[],
    private readonly shutdown: ShutdownState,
  ) {}

  /**
   * Liveness: the process is running. Never touches external dependencies.
   */
  @Get('live')
  live(): { status: string } {
    return { status: 'ok' };
  }

  /**
   * Readiness: runs the indicators the app registered. A failing indicator
   * turns the endpoint into a 503.
   *
   * A draining pod is never ready (M6.2): SIGTERM has already started the
   * close, and a probe that still reaches the socket must not send it new
   * work.
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    const checks: Array<() => PromiseLike<HealthIndicatorResult>> =
      this.indicators.map((indicator) => () => indicator.check());
    if (this.shutdown.draining) {
      checks.unshift(() =>
        Promise.resolve({ shutdown: { status: 'down' as const } }),
      );
    }
    return this.health.check(checks);
  }
}
