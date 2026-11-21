import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import type { ExchangeRateCache } from './exchange-rates.js';
import { EXCHANGE_RATES, RATE_DEVIATION_WARN_PERCENT } from '../tokens.js';

/** The response header the warning rides on. */
export const RATE_DEVIATION_HEADER = 'X-Rate-Deviation-Warning';

/** The `(currency, rate)` pairs a request body may carry. */
const RATE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['currency', 'fxRate'],
  ['tenderCurrency', 'tenderFxRate'],
  ['settleCurrency', 'settleFxRate'],
];

/**
 * Warns when a document's exchange rate deviates from the official one
 * (docs/tasks/m5.md M5.6, the "warning header").
 *
 * The warning does not change the request: the operator may know something the
 * official rate does not (a parallel-market rate, a negotiated one), so the
 * document is processed and the answer carries `X-Rate-Deviation-Warning` with
 * both values. Missing pieces mean no warning: no rate in the body, no cached
 * official rate for that currency, or a deviation within the configured
 * percentage. The gateway never blocks money over a stale cache.
 */
@Injectable()
export class RateDeviationInterceptor implements NestInterceptor {
  constructor(
    @Inject(EXCHANGE_RATES) private readonly rates: ExchangeRateCache,
    @Inject(RATE_DEVIATION_WARN_PERCENT) private readonly warnPercent: number,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<{ body?: unknown }>();
    const response = http.getResponse<{
      setHeader(name: string, value: string): unknown;
    }>();

    const warning = this.inspect(request.body);
    if (warning !== null) {
      response.setHeader(RATE_DEVIATION_HEADER, warning);
    }
    return next.handle();
  }

  /** The header value, or null when the request's rate is fine or unknown. */
  inspect(body: unknown): string | null {
    if (typeof body !== 'object' || body === null) {
      return null;
    }
    const record = body as Record<string, unknown>;

    for (const [currencyKey, rateKey] of RATE_PAIRS) {
      const currency = record[currencyKey];
      const rawRate = record[rateKey];
      if (typeof currency !== 'string' || typeof rawRate !== 'string') {
        continue;
      }

      const rate = Number(rawRate);
      const official = this.rates.official(currency);
      if (!Number.isFinite(rate) || rate <= 0) continue;
      if (official === undefined || !Number.isFinite(official) || official <= 0) {
        continue;
      }

      const deviation = Math.abs(rate - official) / official * 100;
      if (deviation <= this.warnPercent) {
        return null;
      }
      return (
        `${currency} ${rate} vs official ${official} ` +
        `(${deviation.toFixed(2)}% off, limit ${this.warnPercent}%)`
      );
    }
    return null;
  }
}
