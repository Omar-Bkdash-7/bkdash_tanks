import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PRODUCTION_EQUIPMENT_CREATE_RPC,
  PRODUCTION_EQUIPMENT_GET_RPC,
  PRODUCTION_EQUIPMENT_LIST_RPC,
  PRODUCTION_EQUIPMENT_UPDATE_RPC,
} from '@bkdash/contracts';
import { RpcServer, type RpcHandlerContext } from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { EquipmentService } from '../equipment/equipment.service.js';
import { EquipmentRpcHandlers } from './equipment-rpc.handlers.js';

/** The RabbitMQ URL serving the `production.*` queues (optional → brokerless). */
export const PRODUCTION_RPC_RABBIT_URL = Symbol(
  'bkdash.production.rpc.rabbitUrl',
);

/**
 * Runs the production service's equipment queues for the lifetime of the app
 * (docs/tasks/m3.md M3.1): create, update, get and list.
 *
 * M3.2 adds the recipe queues, M3.3 the runs (and the outbox that publishes
 * `production.run.completed.v1`), M3.5 the replies and M3.6 the fuel logs —
 * all of them join this runner the way procurement's queues joined its own.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the inventory/M1.4 pattern.
 */
@Injectable()
export class ProductionRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumerTags: string[] = [];

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PRODUCTION_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'production.rpc.connection_error');
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'production.rpc.channel_error');
    });

    const equipment = new EquipmentRpcHandlers(
      new EquipmentService({ prisma: this.prisma }),
    );

    const server = new RpcServer(this.channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [
        PRODUCTION_EQUIPMENT_CREATE_RPC,
        (raw) => equipment.handleCreate(raw),
      ],
      [
        PRODUCTION_EQUIPMENT_UPDATE_RPC,
        (raw) => equipment.handleUpdate(raw),
      ],
      [PRODUCTION_EQUIPMENT_GET_RPC, (raw) => equipment.handleGet(raw)],
      [PRODUCTION_EQUIPMENT_LIST_RPC, (raw) => equipment.handleList(raw)],
    ];
    for (const [name, handler] of queues) {
      this.consumerTags.push(await server.serve(name, handler));
    }

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'production.rpc.serving',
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
