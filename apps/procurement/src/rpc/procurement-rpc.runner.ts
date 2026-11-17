import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PROCUREMENT_SUPPLIERS_CREATE_RPC,
  PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
  PROCUREMENT_SUPPLIERS_GET_RPC,
  PROCUREMENT_SUPPLIERS_LIST_RPC,
  PROCUREMENT_SUPPLIERS_UPDATE_RPC,
} from '@bkdash/contracts';
import {
  RpcServer,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { SuppliersService } from '../suppliers/suppliers.service.js';
import { SuppliersRpcHandlers } from './supplier-rpc.handlers.js';

/** The RabbitMQ URL serving the `procurement.*` queues (optional → brokerless). */
export const PROCUREMENT_RPC_RABBIT_URL = Symbol(
  'bkdash.procurement.rpc.rabbitUrl',
);

/**
 * Runs the procurement service's supplier queues for the lifetime of the app
 * (docs/tasks/m2.md M2.6): create, update, get, list, deactivate. The invoice,
 * payment and ledger queues arrive with their milestones (M2.7 onwards), and
 * with them the outbox worker.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the inventory/M1.4 pattern.
 */
@Injectable()
export class ProcurementRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumerTags: string[] = [];

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PROCUREMENT_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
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
        'procurement.rpc.connection_error',
      );
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'procurement.rpc.channel_error');
    });

    const suppliers = new SuppliersRpcHandlers(
      new SuppliersService({ prisma: this.prisma }),
    );

    const server = new RpcServer(this.channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [PROCUREMENT_SUPPLIERS_CREATE_RPC, (raw) => suppliers.handleCreate(raw)],
      [PROCUREMENT_SUPPLIERS_UPDATE_RPC, (raw) => suppliers.handleUpdate(raw)],
      [PROCUREMENT_SUPPLIERS_GET_RPC, (raw) => suppliers.handleGet(raw)],
      [PROCUREMENT_SUPPLIERS_LIST_RPC, (raw) => suppliers.handleList(raw)],
      [
        PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
        (raw) => suppliers.handleDeactivate(raw),
      ],
    ];
    for (const [name, handler] of queues) {
      this.consumerTags.push(await server.serve(name, handler));
    }

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'procurement.rpc.serving',
    );
  }

  async onApplicationShutdown(): Promise<void> {
    for (const tag of this.consumerTags) {
      await this.channel?.cancel(tag).catch(() => undefined);
    }
    this.consumerTags = [];
    // A channel killed by the broker never settles its close promise — cap it
    // (the M1.3 transport lesson).
    await Promise.race([
      this.channel?.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    await this.connection?.close().catch(() => undefined);
  }
}
