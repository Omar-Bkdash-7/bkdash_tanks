import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  SALES_CUSTOMERS_CREATE_RPC,
  SALES_CUSTOMERS_GET_RPC,
  SALES_CUSTOMERS_LIST_RPC,
  SALES_CUSTOMERS_UPDATE_RPC,
  SALES_PRICE_LISTS_CREATE_RPC,
  SALES_PRICE_LISTS_GET_RPC,
  SALES_PRICE_LISTS_LIST_RPC,
  SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
  SALES_PRICE_LISTS_UPDATE_RPC,
  SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
} from '@bkdash/contracts';
import {
  RpcClient,
  RpcServer,
  setupTopology,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { CustomerService } from '../customers/customer.service.js';
import { PriceListService } from '../pricing/price-lists.service.js';
import { InventoryPriceItemsResolver } from '../pricing/items-resolver.js';
import { ItemChangedConsumer } from '../consumers/item-changed.consumer.js';
import { CustomerRpcHandlers } from './customer-rpc.handlers.js';
import { PriceListRpcHandlers } from './price-list-rpc.handlers.js';

/** The RabbitMQ URL serving the `sales.*` queues (optional → brokerless). */
export const SALES_RPC_RABBIT_URL = Symbol('bkdash.sales.rpc.rabbitUrl');

/**
 * Runs the sales service's queues for the lifetime of the app:
 *
 * - customers (M4.2): create, update, get, list;
 * - price lists (M4.2): create, update, get, list, item upsert and item
 *   removal.
 *
 * Pricing calls `inventory.items.resolve` over the same channel through an
 * `RpcClient` with Direct Reply-To, so a price row's SKU and name are
 * inventory's, not the caller's. On the events side the service only CONSUMES
 * `inventory.item.changed` (the snapshot refresh); sales publishes nothing
 * yet — its first event is `sales.order.requested` (M4.4), which adds the
 * outbox worker the way M3.3 did for production.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e and unit tests) stay legitimate, the inventory/M1.4 pattern.
 */
@Injectable()
export class SalesRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private eventsChannel?: Channel;
  private consumerTags: string[] = [];
  private rpcClient?: RpcClient;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(SALES_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'sales.rpc.connection_error');
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'sales.rpc.channel_error');
    });

    const rpcClient = new RpcClient(this.channel);
    await rpcClient.start();
    this.rpcClient = rpcClient;
    const items = new InventoryPriceItemsResolver({ client: rpcClient });

    const customers = new CustomerRpcHandlers(
      new CustomerService({ prisma: this.prisma }),
    );
    const priceLists = new PriceListRpcHandlers(
      new PriceListService({ prisma: this.prisma, items }),
    );

    const server = new RpcServer(this.channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [SALES_CUSTOMERS_CREATE_RPC, (raw) => customers.handleCreate(raw)],
      [SALES_CUSTOMERS_UPDATE_RPC, (raw) => customers.handleUpdate(raw)],
      [SALES_CUSTOMERS_GET_RPC, (raw) => customers.handleGet(raw)],
      [SALES_CUSTOMERS_LIST_RPC, (raw) => customers.handleList(raw)],
      [SALES_PRICE_LISTS_CREATE_RPC, (raw) => priceLists.handleCreate(raw)],
      [SALES_PRICE_LISTS_UPDATE_RPC, (raw) => priceLists.handleUpdate(raw)],
      [SALES_PRICE_LISTS_GET_RPC, (raw) => priceLists.handleGet(raw)],
      [SALES_PRICE_LISTS_LIST_RPC, (raw) => priceLists.handleList(raw)],
      [
        SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
        (raw) => priceLists.handleUpsertItem(raw),
      ],
      [
        SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
        (raw) => priceLists.handleRemoveItem(raw),
      ],
    ];
    for (const [name, handler] of queues) {
      this.consumerTags.push(await server.serve(name, handler));
    }

    // The catalogue side: assert the exchange and bind `sales.inventory` to
    // inventory's item changes. Publishing is not wired yet (M4.4).
    this.eventsChannel = await this.connection.createChannel();
    this.eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'sales.events.channel_error');
    });
    await setupTopology(this.eventsChannel, {
      bindings: [
        {
          consumer: 'sales',
          producer: 'inventory',
          patterns: [...ItemChangedConsumer.patterns],
        },
      ],
    });
    const itemChanged = new ItemChangedConsumer(this.channel, {
      client: this.prisma,
    });
    this.consumerTags.push(await itemChanged.start());

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'sales.rpc.serving',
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
    await this.eventsChannel?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
