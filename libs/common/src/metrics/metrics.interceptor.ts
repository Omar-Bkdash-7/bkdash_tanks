import {
  CallHandler,
  ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, tap } from 'rxjs';
import { httpRequestDurationSeconds, httpRequestsTotal } from './metrics.js';

/**
 * Records every HTTP request the app answers (M6.9): count and duration by
 * method, route and status.
 *
 * The route label is the Nest route template when the router has resolved one
 * (`/v1/invoices/:invoiceId`) and the literal path otherwise (an unmatched
 * 404). A concrete path would put an id in a label and create a series per
 * document. `/metrics` itself is skipped so a scrape never appears as API
 * traffic.
 */
@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    if (request.path === '/metrics') return next.handle();

    const startedAt = process.hrtime.bigint();
    const observe = (): void => {
      const route =
        (request.route as { path?: string } | undefined)?.path ??
        request.path ??
        'unknown';
      const labels = {
        method: request.method,
        route,
        status: String(response.statusCode),
      };
      httpRequestsTotal.inc(labels);
      httpRequestDurationSeconds.observe(
        labels,
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    };

    return next.handle().pipe(
      tap({
        next: observe,
        error: observe,
      }),
    );
  }
}
