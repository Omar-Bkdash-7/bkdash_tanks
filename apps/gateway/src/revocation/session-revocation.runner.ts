import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import { setupTopology } from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import {
  SessionRevocationConsumer,
} from './session-revocation.consumer.js';
import type { SessionRevocationStore } from './revocation.store.js';
import {
  GATEWAY_ACCESS_TOKEN_TTL,
  GATEWAY_RABBIT_URL,
  SESSION_REVOCATIONS,
} from '../tokens.js';

/** The gateway's queue over the auth-produced events (topology naming). */
const BINDINGS = [
  {
    consumer: 'gateway',
    producer: 'auth',
    patterns: ['auth.session.revoked.*'],
  },
] as const;

/**
 * Runs the gateway's event consumption for the lifetime of the app
 * (docs/tasks/m1.md M1.8): one amqplib connection at bootstrap, the
 * idempotent topology of the shared messaging lib (the durable queue
 * `gateway.auth` + its DLQ + the three delay queues), then the
 * `auth.session.revoked` consumer writing the Redis revocation keys.
 *
 * A missing broker token makes it all a no-op — brokerless boots (the bare
 * unit/e2e specs of M1.7) are legitimate, exactly like auth's runner.
 */
@Injectable()
export class SessionRevocationRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumerTag?: string;

  constructor(
    @Inject(SESSION_REVOCATIONS)
    private readonly store: SessionRevocationStore,
    @Inject(GATEWAY_RABBIT_URL) @Optional()
    private readonly rabbitUrl?: string,
    @Optional() @Inject(GATEWAY_ACCESS_TOKEN_TTL)
    private readonly accessTokenTtlSeconds?: number,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'gateway.revocation.connection_error',
      );
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'gateway.revocation.channel_error',
      );
    });

    const topology = await setupTopology(this.channel, {
      bindings: BINDINGS.map((binding) => ({ ...binding, patterns: [...binding.patterns] })),
    });
    const queue = topology.queues[0]?.queue ?? 'gateway.auth';

    const consumer = new SessionRevocationConsumer(
      this.channel,
      this.store,
      this.accessTokenTtlSeconds ?? 900,
      this.logger,
    );
    this.consumerTag = await consumer.start();

    this.logger?.info(
      { queue, event: 'auth.session.revoked.*' },
      'gateway.revocation.consuming',
    );
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.consumerTag !== undefined) {
      await this.channel?.cancel(this.consumerTag).catch(() => undefined);
      this.consumerTag = undefined;
    }
    // A channel killed by the broker never settles its close promise — cap
    // it (the M1.3 transport lesson, ephemeral.ts).
    await Promise.race([
      this.channel?.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    await this.connection?.close().catch(() => undefined);
  }
}
