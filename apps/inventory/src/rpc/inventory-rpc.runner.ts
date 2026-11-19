import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  INVENTORY_ADJUSTMENTS_CANCEL_RPC,
  INVENTORY_ADJUSTMENTS_CONFIRM_RPC,
  INVENTORY_ADJUSTMENTS_CREATE_RPC,
  INVENTORY_ADJUSTMENTS_GET_RPC,
  INVENTORY_ADJUSTMENTS_LIST_RPC,
  INVENTORY_ADJUSTMENTS_UPDATE_RPC,
  INVENTORY_CATEGORIES_CREATE_RPC,
  INVENTORY_CATEGORIES_LIST_RPC,
  INVENTORY_CATEGORIES_UPDATE_RPC,
  INVENTORY_ITEMS_ARCHIVE_RPC,
  INVENTORY_ITEMS_CREATE_RPC,
  INVENTORY_ITEMS_LIST_RPC,
  INVENTORY_ITEMS_RESOLVE_RPC,
  INVENTORY_ITEMS_UPDATE_RPC,
  INVENTORY_AVAILABILITY_CHECK_RPC,
  INVENTORY_STOCK_BALANCES_LIST_RPC,
  INVENTORY_STOCK_LEDGER_LIST_RPC,
} from '@bkdash/contracts';
import {
  EventPublisher,
  RpcServer,
  setupTopology,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import { OutboxService, OutboxWorker } from '@bkdash/outbox';
import { PurchaseInvoiceConsumer } from '../consumers/purchase-invoice.consumer.js';
import { ProductionRunConsumer } from '../consumers/production-run.consumer.js';
import { SalesConsumer } from '../consumers/sales.consumer.js';
import { StockEngine } from '../stock/stock-engine.js';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { CategoriesService } from '../catalog/categories.service.js';
import { ItemsService } from '../catalog/items.service.js';
import { AdjustmentsService } from '../stock/adjustments.service.js';
import { StockReadsService } from '../stock/stock-reads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CategoriesRpcHandlers,
  ItemsRpcHandlers,
} from './catalog-rpc.handlers.js';
import { AdjustmentsRpcHandlers } from './adjustment-rpc.handlers.js';
import { StockRpcHandlers } from './stock-rpc.handlers.js';

/** The RabbitMQ URL serving the `inventory.*` queues (optional → brokerless). */
export const INVENTORY_RPC_RABBIT_URL = Symbol('bkdash.inventory.rpc.rabbitUrl');

/**
 * Runs the inventory service's seventeen queues for the lifetime of the app
 * (docs/tasks/m2.md M2.2, M2.4 and M2.5): the eight catalogue queues — items
 * create/update/archive/list/resolve and categories create/update/list — the
 * six stock-adjustment queues — create/update/confirm/cancel/get/list — the
 * three read queues — balances list, ledger list, availability check — and the
 * CONFIRM channel feeding the transactional outbox that publishes
 * `inventory.item.changed.v1` and `inventory.stock-low.v1`.
 *
 * A missing broker token makes the whole runner a no-op — bare boots (the
 * generated e2e, unit tests) stay legitimate, the M1.4 pattern.
 */
@Injectable()
export class InventoryRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private eventsChannel?: amqp.ConfirmChannel;
  private consumerTags: string[] = [];
  private outboxWorker?: OutboxWorker;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(INVENTORY_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'inventory.rpc.connection_error');
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'inventory.rpc.channel_error');
    });

    const outbox = new OutboxService();
    const items = new ItemsRpcHandlers(
      new ItemsService({ prisma: this.prisma, outbox }),
    );
    const categories = new CategoriesRpcHandlers(
      new CategoriesService({ prisma: this.prisma }),
    );
    const adjustments = new AdjustmentsRpcHandlers(
      new AdjustmentsService({ prisma: this.prisma }),
    );
    const reads = new StockRpcHandlers(
      new StockReadsService({ prisma: this.prisma }),
    );

    // Every item write carries the request's correlation id into its event;
    // the read queues ignore it.
    const server = new RpcServer(this.channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [INVENTORY_ITEMS_CREATE_RPC, (raw, ctx) => items.handleCreate(raw, ctx)],
      [INVENTORY_ITEMS_UPDATE_RPC, (raw, ctx) => items.handleUpdate(raw, ctx)],
      [INVENTORY_ITEMS_ARCHIVE_RPC, (raw, ctx) => items.handleArchive(raw, ctx)],
      [INVENTORY_ITEMS_LIST_RPC, (raw) => items.handleList(raw)],
      [INVENTORY_ITEMS_RESOLVE_RPC, (raw) => items.handleResolve(raw)],
      [INVENTORY_CATEGORIES_CREATE_RPC, (raw) => categories.handleCreate(raw)],
      [INVENTORY_CATEGORIES_UPDATE_RPC, (raw) => categories.handleUpdate(raw)],
      [INVENTORY_CATEGORIES_LIST_RPC, (raw) => categories.handleList(raw)],
      [INVENTORY_ADJUSTMENTS_CREATE_RPC, (raw) => adjustments.handleCreate(raw)],
      [INVENTORY_ADJUSTMENTS_UPDATE_RPC, (raw) => adjustments.handleUpdate(raw)],
      [INVENTORY_ADJUSTMENTS_CONFIRM_RPC, (raw) => adjustments.handleConfirm(raw)],
      [INVENTORY_ADJUSTMENTS_CANCEL_RPC, (raw) => adjustments.handleCancel(raw)],
      [INVENTORY_ADJUSTMENTS_GET_RPC, (raw) => adjustments.handleGet(raw)],
      [INVENTORY_ADJUSTMENTS_LIST_RPC, (raw) => adjustments.handleList(raw)],
      [INVENTORY_STOCK_BALANCES_LIST_RPC, (raw) => reads.handleBalancesList(raw)],
      [INVENTORY_STOCK_LEDGER_LIST_RPC, (raw) => reads.handleLedgerList(raw)],
      [INVENTORY_AVAILABILITY_CHECK_RPC, (raw) => reads.handleAvailabilityCheck(raw)],
    ];
    for (const [name, handler] of queues) {
      this.consumerTags.push(await server.serve(name, handler));
    }

    // The outbox side: assert the events exchange (idempotent), then publish
    // due rows on a CONFIRM channel — the worker resolves per row only after
    // the broker confirms.
    this.eventsChannel = await this.connection.createConfirmChannel();
    this.eventsChannel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'inventory.outbox.channel_error');
    });
    // The purchase side (M2.8), the production side (M3.4) and the sales side
    // (M4.5 and M4.7.1): procurement's confirmation/cancellation land on
    // `inventory.procurement`, a completed run on `inventory.production`, a
    // confirmed/cancelled order and a submitted invoice on `inventory.sales`,
    // and every consumer answers on the same exchange through the outbox.
    await setupTopology(this.eventsChannel, {
      bindings: [
        {
          consumer: 'inventory',
          producer: 'procurement',
          patterns: [...PurchaseInvoiceConsumer.patterns],
        },
        {
          consumer: 'inventory',
          producer: 'production',
          patterns: [...ProductionRunConsumer.patterns],
        },
        {
          consumer: 'inventory',
          producer: 'sales',
          patterns: [...SalesConsumer.patterns],
        },
      ],
    });
    const engine = new StockEngine(outbox);
    const purchaseConsumer = new PurchaseInvoiceConsumer(this.channel, {
      client: this.prisma,
      engine,
      outbox,
    });
    this.consumerTags.push(await purchaseConsumer.start());
    const productionConsumer = new ProductionRunConsumer(this.channel, {
      client: this.prisma,
      engine,
      outbox,
    });
    this.consumerTags.push(await productionConsumer.start());
    const salesConsumer = new SalesConsumer(this.channel, {
      client: this.prisma,
      outbox,
      engine,
    });
    this.consumerTags.push(await salesConsumer.start());
    const publisher = new EventPublisher({ channel: this.eventsChannel });
    this.outboxWorker = new OutboxWorker({
      client: this.prisma,
      publisher,
      ...(this.logger
        ? {
            onError: (error: unknown) => {
              this.logger?.error(
                {
                  err: error instanceof Error ? error.message : String(error),
                },
                'inventory.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    this.outboxWorker.start();

    this.logger?.info({ queues: queues.map(([name]) => name) }, 'inventory.rpc.serving');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.outboxWorker?.stop().catch(() => undefined);
    this.outboxWorker = undefined;
    for (const tag of this.consumerTags) {
      await this.channel?.cancel(tag).catch(() => undefined);
    }
    this.consumerTags = [];
    // A channel killed by the broker (e.g. a 404) never settles its close
    // promise — cap it (the M1.3 transport lesson, ephemeral.ts).
    await Promise.race([
      this.channel?.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    await this.eventsChannel?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
