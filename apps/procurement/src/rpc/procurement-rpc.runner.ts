import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  PROCUREMENT_INVOICES_CANCEL_RPC,
  PROCUREMENT_INVOICES_CONFIRM_RPC,
  PROCUREMENT_INVOICES_CREATE_RPC,
  PROCUREMENT_INVOICES_GET_RPC,
  PROCUREMENT_INVOICES_LIST_RPC,
  PROCUREMENT_INVOICES_RETRY_RPC,
  PROCUREMENT_INVOICES_UPDATE_RPC,
  PROCUREMENT_PAYMENTS_CREATE_RPC,
  PROCUREMENT_PAYMENTS_GET_RPC,
  PROCUREMENT_PAYMENTS_LIST_RPC,
  PROCUREMENT_PAYMENTS_VOID_RPC,
  PROCUREMENT_SUPPLIERS_CREATE_RPC,
  PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
  PROCUREMENT_SUPPLIERS_GET_RPC,
  PROCUREMENT_SUPPLIERS_LIST_RPC,
  PROCUREMENT_SUPPLIERS_UPDATE_RPC,
} from '@bkdash/contracts';
import {
  EventPublisher,
  RpcClient,
  RpcServer,
  setupTopology,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import { OutboxService, OutboxWorker } from '@bkdash/outbox';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { PrismaService } from '../prisma/prisma.service.js';
import { SuppliersService } from '../suppliers/suppliers.service.js';
import {
  InventoryMovementsConsumer,
} from '../consumers/movements.consumer.js';
import { InventoryItemsResolver } from '../purchasing/items-resolver.js';
import { PurchaseInvoicesService } from '../purchasing/purchase-invoices.service.js';
import { SuppliersRpcHandlers } from './supplier-rpc.handlers.js';
import { PurchaseInvoicesRpcHandlers } from './purchase-invoice-rpc.handlers.js';
import { SupplierPaymentsService } from '../payments/supplier-payments.service.js';
import { SupplierPaymentsRpcHandlers } from './supplier-payment-rpc.handlers.js';

/** The RabbitMQ URL serving the `procurement.*` queues (optional → brokerless). */
export const PROCUREMENT_RPC_RABBIT_URL = Symbol(
  'bkdash.procurement.rpc.rabbitUrl',
);

/**
 * Runs the procurement service's sixteen queues for the lifetime of the app
 * (docs/tasks/m2.md M2.6, M2.7 and M2.9): the five supplier queues (create,
 * update, get, list, deactivate), the seven purchase-invoice queues (create,
 * update, confirm, cancel, get, list, retry) and the four payment queues
 * (create, void, get, list), plus the CONFIRM channel feeding the
 * transactional outbox that publishes
 * `procurement.purchase-invoice.confirmed.v1` and `.cancelled.v1`.
 *
 * `inventory.items.resolve` is called over the same channel through an
 * `RpcClient` with Direct Reply-To.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the inventory/M1.4 pattern.
 */
@Injectable()
export class ProcurementRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private eventsChannel?: amqp.ConfirmChannel;
  private consumerTags: string[] = [];
  private outboxWorker?: OutboxWorker;
  private rpcClient?: RpcClient;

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

    const outbox = new OutboxService();
    const rpcClient = new RpcClient(this.channel);
    await rpcClient.start();
    this.rpcClient = rpcClient;

    const suppliers = new SuppliersRpcHandlers(
      new SuppliersService({ prisma: this.prisma }),
    );
    const invoices = new PurchaseInvoicesRpcHandlers(
      new PurchaseInvoicesService({
        prisma: this.prisma,
        outbox,
        items: new InventoryItemsResolver({ client: rpcClient }),
      }),
    );

    const payments = new SupplierPaymentsRpcHandlers(
      new SupplierPaymentsService({ prisma: this.prisma, outbox }),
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
      [PROCUREMENT_INVOICES_CREATE_RPC, (raw) => invoices.handleCreate(raw)],
      [PROCUREMENT_INVOICES_UPDATE_RPC, (raw) => invoices.handleUpdate(raw)],
      [PROCUREMENT_INVOICES_CONFIRM_RPC, (raw) => invoices.handleConfirm(raw)],
      [PROCUREMENT_INVOICES_CANCEL_RPC, (raw) => invoices.handleCancel(raw)],
      [PROCUREMENT_INVOICES_GET_RPC, (raw) => invoices.handleGet(raw)],
      [PROCUREMENT_INVOICES_LIST_RPC, (raw) => invoices.handleList(raw)],
      [PROCUREMENT_INVOICES_RETRY_RPC, (raw) => invoices.handleRetry(raw)],
      [PROCUREMENT_PAYMENTS_CREATE_RPC, (raw) => payments.handleCreate(raw)],
      [PROCUREMENT_PAYMENTS_VOID_RPC, (raw) => payments.handleVoid(raw)],
      [PROCUREMENT_PAYMENTS_GET_RPC, (raw) => payments.handleGet(raw)],
      [PROCUREMENT_PAYMENTS_LIST_RPC, (raw) => payments.handleList(raw)],
    ];
    for (const [name, handler] of queues) {
      this.consumerTags.push(await server.serve(name, handler));
    }

    // The outbox side: assert the events exchange (idempotent), then publish
    // due rows on a CONFIRM channel — the worker resolves per row only after
    // the broker confirms.
    this.eventsChannel = await this.connection.createConfirmChannel();
    this.eventsChannel.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'procurement.outbox.channel_error',
      );
    });
    // The inventory reply side (M2.8): APPLIED / REJECTED move the invoice's
    // inventoryStatus on `procurement.inventory`.
    await setupTopology(this.eventsChannel, {
      bindings: [
        {
          consumer: 'procurement',
          producer: 'inventory',
          patterns: [...InventoryMovementsConsumer.patterns],
        },
      ],
    });
    const movementsConsumer = new InventoryMovementsConsumer(this.channel, {
      client: this.prisma,
    });
    this.consumerTags.push(await movementsConsumer.start());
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
                'procurement.outbox.worker_error',
              );
            },
          }
        : {}),
    });
    this.outboxWorker.start();

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'procurement.rpc.serving',
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await this.outboxWorker?.stop().catch(() => undefined);
    this.outboxWorker = undefined;
    await this.rpcClient?.stop().catch(() => undefined);
    this.rpcClient = undefined;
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
    await this.eventsChannel?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
