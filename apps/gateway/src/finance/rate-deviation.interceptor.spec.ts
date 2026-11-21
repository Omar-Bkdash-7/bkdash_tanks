import { describe, expect, it, vi } from 'vitest';
import {
  FINANCE_EXCHANGE_RATE_UPDATED_EVENT,
  type EventEnvelope,
} from '@bkdash/contracts';
import { ExchangeRateCache } from './exchange-rates.js';
import { ExchangeRateConsumer } from './exchange-rate.consumer.js';
import {
  RATE_DEVIATION_HEADER,
  RateDeviationInterceptor,
} from './rate-deviation.interceptor.js';

/**
 * M5.6's gateway half (docs/tasks/m5.md): the consumer refreshes the cached
 * current rate, and a document whose rate deviates from it beyond the
 * configured percentage comes back with a warning header — while the request
 * itself is untouched, because a rate is a business decision, not a typo the
 * gateway gets to block.
 */

const envelopeOf = (type: string, data: unknown): EventEnvelope =>
  ({
    id: '018f0000-0000-7cc2-9d3e-000000000009',
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: 'finance',
    correlationId: 'corr-1',
    actor: { userId: '018f0000-0000-7cc2-9d3e-000000000001' },
    data,
  }) as EventEnvelope;

/** Exposes the protected handler (the base class owns the amqp plumbing). */
class TestConsumer extends ExchangeRateConsumer {
  apply(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

const fakeChannel = (): unknown => ({
  prefetch: vi.fn(),
  consume: vi.fn(),
  ack: vi.fn(),
});

function interceptorWith(percent: number): {
  interceptor: RateDeviationInterceptor;
  cache: ExchangeRateCache;
  setHeader: ReturnType<typeof vi.fn>;
} {
  const cache = new ExchangeRateCache();
  const interceptor = new RateDeviationInterceptor(cache, percent);
  const setHeader = vi.fn();
  return { interceptor, cache, setHeader };
}

function run(
  interceptor: RateDeviationInterceptor,
  setHeader: ReturnType<typeof vi.fn>,
  body: unknown,
): void {
  const next = { handle: () => ({ pipe: () => undefined }) };
  interceptor
    .intercept(
      {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ body }),
          getResponse: () => ({ setHeader }),
        }),
      } as never,
      next as never,
    )
    .pipe?.();
}

describe('gateway exchange rates (M5.6)', () => {
  it('a new rate event refreshes the cached value', async () => {
    const cache = new ExchangeRateCache();
    const consumer = new TestConsumer(fakeChannel() as never, cache, undefined);

    await consumer.apply(
      envelopeOf(FINANCE_EXCHANGE_RATE_UPDATED_EVENT, {
        currency: 'USD',
        rate: '15000',
        effectiveAt: '2026-11-01T00:00:00.000Z',
      }),
    );

    expect(cache.official('USD')).toBe(15000);
  });

  it('a foreign event is ignored and a malformed one throws to the DLQ', async () => {
    const cache = new ExchangeRateCache();
    const consumer = new TestConsumer(fakeChannel() as never, cache, undefined);

    await consumer.apply(envelopeOf('sales.payment.received.v1', {}));
    expect(cache.official('USD')).toBeUndefined();

    await expect(
      consumer.apply(
        envelopeOf(FINANCE_EXCHANGE_RATE_UPDATED_EVENT, { currency: 'US' }),
      ),
    ).rejects.toThrow();
  });

  it('warns when the rate is beyond the configured percentage', () => {
    const { interceptor, cache, setHeader } = interceptorWith(5);
    cache.setBaseCurrency('SYP');
    cache.set('USD', '15000');

    run(interceptor, setHeader, { currency: 'USD', fxRate: '16000' });

    expect(setHeader).toHaveBeenCalledWith(
      RATE_DEVIATION_HEADER,
      expect.stringContaining('6.67% off'),
    );
  });

  it('stays quiet within the limit, for the base currency and without a rate', () => {
    const { interceptor, cache, setHeader } = interceptorWith(5);
    cache.setBaseCurrency('SYP');
    cache.set('USD', '15000');

    run(interceptor, setHeader, { currency: 'USD', fxRate: '15100' }); // 0.67%
    run(interceptor, setHeader, { currency: 'SYP', fxRate: '1' }); // base = 1
    run(interceptor, setHeader, { currency: 'EUR', fxRate: '12000' }); // uncached
    run(interceptor, setHeader, { description: 'no rates here' });

    expect(setHeader).not.toHaveBeenCalledWith(
      RATE_DEVIATION_HEADER,
      expect.anything(),
    );
  });

  it('understands the sales payment pair as well', () => {
    const { interceptor, cache, setHeader } = interceptorWith(5);
    cache.setBaseCurrency('SYP');
    cache.set('USD', '15000');

    run(interceptor, setHeader, {
      settleCurrency: 'USD',
      settleFxRate: '12000',
    });

    expect(setHeader).toHaveBeenCalledWith(
      RATE_DEVIATION_HEADER,
      expect.stringContaining('20.00% off'),
    );
  });
});
