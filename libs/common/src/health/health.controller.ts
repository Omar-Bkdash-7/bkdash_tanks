import { Controller, Get, Inject } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
} from '@nestjs/terminus';
import {
  READINESS_INDICATORS,
  type ReadinessIndicator,
} from './readiness.js';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    @Inject(READINESS_INDICATORS)
    private readonly indicators: ReadinessIndicator[],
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
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check(
      this.indicators.map((indicator) => () => indicator.check()),
    );
  }
}
