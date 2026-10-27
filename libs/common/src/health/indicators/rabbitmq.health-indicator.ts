import * as amqplib from 'amqplib';
import type { ChannelModel } from 'amqplib';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { HealthIndicatorResult } from '@nestjs/terminus';
import type { ReadinessIndicator } from '../readiness.js';

/**
 * Readiness indicator for RabbitMQ: opens an ephemeral connection and closes
 * it again. Failures and timeouts make the attempt builder mark the indicator
 * down; a best-effort close avoids dangling sockets.
 */
export class RabbitMqHealthIndicator implements ReadinessIndicator {
  readonly key = 'rabbitmq' as const;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly amqpUrl: string,
    private readonly timeoutMs: number = 2_000,
  ) {}

  check(): PromiseLike<HealthIndicatorResult> {
    return this.healthIndicatorService
      .check(this.key)
      .attempt(async ({ signal }) => {
        let model: ChannelModel | undefined;
        const onAbort = () => {
          model?.close().catch(() => undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          model = await amqplib.connect(this.amqpUrl);
        } finally {
          if (model) {
            await model.close().catch(() => undefined);
          }
        }
      })
      .withTimeout(this.timeoutMs);
  }
}
