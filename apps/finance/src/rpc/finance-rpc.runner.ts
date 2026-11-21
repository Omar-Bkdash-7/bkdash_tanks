import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  FINANCE_ACCOUNTS_CREATE_RPC,
  FINANCE_ACCOUNTS_GET_RPC,
  FINANCE_ACCOUNTS_LIST_RPC,
  FINANCE_ACCOUNTS_UPDATE_RPC,
  FINANCE_CATEGORIES_CREATE_RPC,
  FINANCE_CATEGORIES_LIST_RPC,
  FINANCE_CATEGORIES_UPDATE_RPC,
  FINANCE_EXPENSES_CREATE_RPC,
  FINANCE_EXPENSES_GET_RPC,
  FINANCE_EXPENSES_LIST_RPC,
  FINANCE_EXPENSES_VOID_RPC,
} from '@bkdash/contracts';
import {
  MessagingSupervisor,
  RpcServer,
  type MessagingSession,
  type RpcHandlerContext,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { AccountsService } from '../accounts/accounts.service.js';
import { CategoriesService } from '../categories/categories.service.js';
import { ExpensesService } from '../expenses/expenses.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FinanceRpcHandlers } from './finance-rpc.handlers.js';

/** The RabbitMQ URL serving the `finance.*` queues (optional → brokerless). */
export const FINANCE_RPC_RABBIT_URL = Symbol('bkdash.finance.rpc.rabbitUrl');

/**
 * Runs the finance service's queues for the lifetime of the app (M5.5):
 * `finance.accounts.*`, `finance.categories.*` and `finance.expenses.*`.
 *
 * The wiring is a {@link MessagingSupervisor} session, so a broker restart
 * rebuilds the queues instead of leaving them without a consumer. finance
 * publishes nothing in M5.5 (exchange rates arrive with M5.6), so there is no
 * outbox worker here yet.
 *
 * A missing broker token makes the runner a no-op — bare boots (the generated
 * e2e, unit tests) stay legitimate, the M1.4 pattern.
 */
@Injectable()
export class FinanceRpcRunner {
  private supervisor?: MessagingSupervisor;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(FINANCE_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'finance.rpc',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /** Opens the finance queues on one live connection. */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'finance.rpc.channel_error');
    });

    const handlers = new FinanceRpcHandlers(
      new AccountsService(this.prisma),
      new CategoriesService(this.prisma),
      new ExpensesService(this.prisma),
    );

    const server = new RpcServer(channel);
    const queues: Array<
      [string, (raw: unknown, ctx: RpcHandlerContext) => Promise<unknown>]
    > = [
      [FINANCE_ACCOUNTS_CREATE_RPC, (raw) => handlers.handleAccountCreate(raw)],
      [FINANCE_ACCOUNTS_UPDATE_RPC, (raw) => handlers.handleAccountUpdate(raw)],
      [FINANCE_ACCOUNTS_GET_RPC, (raw) => handlers.handleAccountGet(raw)],
      [FINANCE_ACCOUNTS_LIST_RPC, (raw) => handlers.handleAccountList(raw)],
      [FINANCE_CATEGORIES_CREATE_RPC, (raw) => handlers.handleCategoryCreate(raw)],
      [FINANCE_CATEGORIES_UPDATE_RPC, (raw) => handlers.handleCategoryUpdate(raw)],
      [FINANCE_CATEGORIES_LIST_RPC, (raw) => handlers.handleCategoryList(raw)],
      [FINANCE_EXPENSES_CREATE_RPC, (raw) => handlers.handleExpenseCreate(raw)],
      [FINANCE_EXPENSES_VOID_RPC, (raw) => handlers.handleExpenseVoid(raw)],
      [FINANCE_EXPENSES_GET_RPC, (raw) => handlers.handleExpenseGet(raw)],
      [FINANCE_EXPENSES_LIST_RPC, (raw) => handlers.handleExpenseList(raw)],
    ];

    const consumerTags: string[] = [];
    for (const [name, handler] of queues) {
      consumerTags.push(await server.serve(name, handler));
    }

    this.logger?.info(
      { queues: queues.map(([name]) => name) },
      'finance.rpc.serving',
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
