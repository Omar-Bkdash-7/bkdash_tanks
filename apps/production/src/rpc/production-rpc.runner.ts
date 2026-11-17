import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PRODUCTION_BOMS_ACTIVATE_RPC,
  PRODUCTION_BOMS_CREATE_RPC,
  PRODUCTION_BOMS_GET_RPC,
  PRODUCTION_BOMS_LIST_RPC,
  PRODUCTION_BOMS_UPDATE_RPC,
  PRODUCTION_EQUIPMENT_CREATE_RPC,
  PRODUCTION_EQUIPMENT_GET_RPC,
  PRODUCTION_EQUIPMENT_LIST_RPC,
  PRODUCTION_EQUIPMENT_UPDATE_RPC,
} from '@bkdash/contracts';
import {
  RpcClient,
  RpcServer,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { EquipmentService } from '../equipment/equipment.service.js';
import { BomService } from '../boms/bom.service.js';
import { InventoryItemsResolver } from '../boms/items-resolver.js';
import { EquipmentRpcHandlers } from './equipment-rpc.handlers.js';
import { BomRpcHandlers } from './bom-rpc.handlers.js';

/** The RabbitMQ URL serving the `production.*` queues (optional → brokerless). */
export const PRODUCTION_RPC_RABBIT_URL = Symbol(
  'bkdash.production.rpc.rabbitUrl',
);

/**
 * Runs the production service's queues for the lifetime of the app:
 *
 * - equipment (M3.1): create, update, get, list;
 * - recipes (M3.2): create, update, activate, get, list.
 *
 * Recipe entry calls `inventory.items.resolve` over the same channel through
 * an `RpcClient` with Direct Reply-To, so the snapshots are inventory's, not
 * guesses. M3.3 adds the runs (and the outbox that publishes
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
  private rpcClient?: RpcClient;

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

    const rpcClient = new RpcClient(this.channel);
    await rpcClient.start();
    this.rpcClient = rpcClient;

    const equipment = new EquipmentRpcHandlers(
      new EquipmentService({ prisma: this.prisma }),
    );
    const boms = new BomRpcHandlers(
      new BomService({
        prisma: this.prisma,
        items: new InventoryItemsResolver({ client: rpcClient }),
      }),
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
      [PRODUCTION_BOMS_CREATE_RPC, (raw) => boms.handleCreate(raw)],
      [PRODUCTION_BOMS_UPDATE_RPC, (raw) => boms.handleUpdate(raw)],
      [PRODUCTION_BOMS_ACTIVATE_RPC, (raw) => boms.handleActivate(raw)],
      [PRODUCTION_BOMS_GET_RPC, (raw) => boms.handleGet(raw)],
      [PRODUCTION_BOMS_LIST_RPC, (raw) => boms.handleList(raw)],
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
    await this.rpcClient?.stop().catch(() => undefined);
    this.rpcClient = undefined;
    // A channel killed by the broker never settles its close promise — cap it
    // (the M1.3 transport lesson).
    await Promise.race([
      this.channel?.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    await this.connection?.close().catch(() => undefined);
  }
}
