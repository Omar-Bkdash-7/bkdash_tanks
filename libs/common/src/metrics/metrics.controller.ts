import { Controller, Get, Header } from '@nestjs/common';
import { METRICS_REGISTRY } from './metrics.js';

/**
 * `GET /metrics` in the Prometheus text format (M6.9).
 *
 * It sits OUTSIDE the API surface on purpose: no `/v1` prefix, no
 * authentication, and the HTTPRoute only matches `/v1`, `/docs` and `/health`,
 * so the public Gateway never forwards it. Prometheus scrapes the pod address
 * directly (the `prometheus.io/port` annotation).
 */
@Controller('metrics')
export class MetricsController {
  @Get()
  @Header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('cache-control', 'no-store')
  async metrics(): Promise<string> {
    return METRICS_REGISTRY.metrics();
  }
}
