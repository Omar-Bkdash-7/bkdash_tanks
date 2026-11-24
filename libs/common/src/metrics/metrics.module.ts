import { Module, type DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MetricsController } from './metrics.controller.js';
import { HttpMetricsInterceptor } from './metrics.interceptor.js';
import {
  OUTBOX_METRICS_DATABASE_URL,
  OutboxAgeCollector,
} from './outbox-age.collector.js';

export interface MetricsModuleOptions {
  /**
   * The service's own database. With it, the module samples
   * `outbox_events`; without it (the gateway has no database) the app still
   * serves HTTP and event metrics, just no outbox age.
   */
  postgresUrl?: string;
}

/**
 * Process metrics for every app (docs/tasks/m6.md M6.9).
 *
 * ```ts
 * MetricsModule.forRoot({ postgresUrl: prismaUrl })
 * ```
 *
 * Registers `GET /metrics` (Prometheus text format), the interceptor that
 * counts every request, and — when a database URL is given — the collector
 * behind the outbox age gauge. The registry itself is a module-level singleton
 * shared with the event consumers in `@bkdash/messaging`, so one scrape sees
 * HTTP, events and outbox together.
 */
@Module({})
export class MetricsModule {
  static forRoot(options: MetricsModuleOptions = {}): DynamicModule {
    const providers: DynamicModule['providers'] = [
      { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
    ];
    if (options.postgresUrl) {
      providers.push({
        provide: OUTBOX_METRICS_DATABASE_URL,
        useValue: options.postgresUrl,
      });
      providers.push(OutboxAgeCollector);
    }

    return {
      module: MetricsModule,
      controllers: [MetricsController],
      providers,
    };
  }
}
