import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  HR_WORKERS_CREATE_RPC,
  HR_WORKERS_GET_RPC,
  HR_WORKERS_LIST_RPC,
  HR_WORKERS_RATES_ADD_RPC,
  HR_WORKERS_RATES_LIST_RPC,
  HR_WORKERS_UPDATE_RPC,
} from '@bkdash/contracts';
import {
  MessagingSupervisor,
  RpcServer,
  type MessagingSession,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { WorkersService } from '../workers/workers.service.js';
import { WorkerRpcHandlers } from './worker-rpc.handlers.js';

/** The RabbitMQ URL serving the `hr.*` queues (optional → brokerless). */
export const HR_RPC_RABBIT_URL = Symbol('bkdash.hr.rpc.rabbitUrl');

/**
 * Runs the HR service's six queues for the lifetime of the app (M5.1):
 * `hr.workers.create/update/get/list` and the pay history's
 * `hr.workers.rates.add/list`.
 *
 * M5.2 adds attendance and adjustments, M5.3 the payroll calculation and M5.4
 * its approval and payment — those queues join this runner the way sales grew
 * over M4. No events are published yet, so there is no outbox worker here; the
 * table exists from this migration because M5.2 starts using it.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * rebuilds the queues instead of leaving them without a consumer.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the M1.4 pattern.
 */
@Injectable()
export class HrRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(HR_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'hr.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the HR queues on one live connection; the supervisor re-runs it after
   * every reconnect, so the server and its hand-built services are fresh.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'hr.rpc.channel_error');
    });

    const workers = new WorkerRpcHandlers(new WorkersService(this.prisma));
    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [HR_WORKERS_CREATE_RPC, (raw) => workers.handleCreate(raw)],
      [HR_WORKERS_UPDATE_RPC, (raw) => workers.handleUpdate(raw)],
      [HR_WORKERS_GET_RPC, (raw) => workers.handleGet(raw)],
      [HR_WORKERS_LIST_RPC, (raw) => workers.handleList(raw)],
      [HR_WORKERS_RATES_ADD_RPC, (raw) => workers.handleRateAdd(raw)],
      [HR_WORKERS_RATES_LIST_RPC, (raw) => workers.handleRatesList(raw)],
    ];

    const consumerTags: string[] = [];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'hr.rpc.serving',
    );

    return {
      stop: async () => {
        for (const tag of consumerTags) {
          await channel.cancel(tag).catch(() => undefined);
        }
        // A channel killed by the broker never settles its close promise — cap
        // it (the M1.3 transport lesson).
        await Promise.race([
          channel.close().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
  }
}
