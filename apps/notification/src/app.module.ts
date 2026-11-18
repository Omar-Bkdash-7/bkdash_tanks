import {
  Inject,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestModule,
  Optional,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  CorrelationIdMiddleware,
  ConfigModule,
  HealthModule,
  LoggingModule,
  type AppConfig,
} from '@bkdash/common';
import { RpcClient, setupTopology } from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import type { NotificationConfig } from './config/notification.config.js';
import { Mailer } from './mail/mailer.js';
import { NotificationService } from './notification.service.js';
import { PrismaModule } from './prisma/prisma.module.js';
import {
  OTP_SEND_QUEUE,
  OtpSendCommandConsumer,
} from './otp-command/otp-command.consumer.js';
import { SalesEventsConsumer } from './events/sales-events.consumer.js';
import { AuthStaffRecipients } from './events/staff-recipients.js';

/** DI token carrying the validated notification environment. */
export const NOTIFICATION_CONFIG = Symbol('bkdash.notification.config');
/** DI token carrying the RabbitMQ URL of the OTP command queue. */
export const OTP_COMMAND_RABBIT_URL = Symbol(
  'bkdash.notification.otp.rabbitUrl',
);

/**
 * Runs the ephemeral `notification.otp.send` consumer for the lifetime of
 * the app: opens one amqplib connection + channel at bootstrap, starts the
 * consumer (asserting its durable queue idempotently) and tears everything
 * down on shutdown. A missing RabbitMQ token makes it a no-op — brokerless
 * boots (the generated e2e, unit tests) are legitimate.
 */
@Injectable()
export class OtpCommandRunner
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumer?: OtpSendCommandConsumer;

  constructor(
    @Optional() @Inject(OTP_COMMAND_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Inject(NotificationService)
    private readonly notifications?: NotificationService,
    @Optional() @Inject(LOGGER)
    private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl || !this.notifications) {
      return; // Brokerless boot (generated e2e, unit tests).
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'notification.otp.connection_error',
      );
    });
    this.channel = await this.connection.createChannel();
    this.consumer = new OtpSendCommandConsumer(
      this.channel,
      OTP_SEND_QUEUE,
      this.notifications,
      this.logger,
    );
    const consumerTag = await this.consumer.start();
    this.logger?.info(
      { queue: OTP_SEND_QUEUE, consumerTag },
      'notification.otp.consumer_started',
    );
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.consumer?.stop();
    } finally {
      await this.channel?.close();
      await this.connection?.close();
    }
  }
}

/**
 * Consumes the sales events of the catalog (M4.3: `sales.customer.approved` →
 * the approval email; M4.4: `sales.order.requested` → the staff alert, whose
 * recipients come from `auth.users.by-permission` over the same channel).
 * Like the OTP runner, a missing broker token makes it a no-op, so
 * brokerless boots stay legitimate.
 */
@Injectable()
export class SalesEventsRunner
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumer?: SalesEventsConsumer;
  private consumerTag?: string;
  private rpcClient?: RpcClient;

  constructor(
    @Optional() @Inject(OTP_COMMAND_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Inject(NotificationService)
    private readonly notifications?: NotificationService,
    @Optional() @Inject(LOGGER)
    private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl || !this.notifications) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error(
        { err: err.message },
        'notification.sales.connection_error',
      );
    });
    this.channel = await this.connection.createChannel();
    // The queue, its delay queues and the sales event bindings are asserted
    // here, before the consumer starts.
    await setupTopology(this.channel, {
      bindings: [
        {
          consumer: 'notification',
          producer: 'sales',
          patterns: [...SalesEventsConsumer.patterns],
        },
      ],
    });
    const rpcClient = new RpcClient(this.channel);
    await rpcClient.start();
    this.rpcClient = rpcClient;
    this.consumer = new SalesEventsConsumer(
      this.channel,
      this.notifications,
      new AuthStaffRecipients({ client: rpcClient }),
    );
    this.consumerTag = await this.consumer.start();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.consumerTag) {
      await this.consumer?.stop(this.consumerTag).catch(() => undefined);
    }
    await this.rpcClient?.stop().catch(() => undefined);
    this.rpcClient = undefined;
    await this.channel?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}

@Module({})
export class AppModule implements NestModule {
  /**
   * `main.ts` validates the environment first and shares the same validated
   * configs and logger instance with the framework (the M0.6 opt-in
   * pattern): the notification stack — Prisma ledger, Mailer and the OTP
   * command consumer — is provided ONLY when its environment is passed, so
   * the generated boot e2e keeps working without any of it.
   */
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    /** Validated by `loadNotificationConfig` (absent in bare boots). */
    notification?: NotificationConfig;
    /** Overrides `notification.databaseUrl` (Testcontainers int tests). */
    prismaUrl?: string;
    /** When set, the app consumes the ephemeral `notification.otp.send`. */
    rabbitUrl?: string;
  }): DynamicModule {
    const imports: DynamicModule[] = [
      ConfigModule.forRoot({ config: options.config }),
      LoggingModule.forRoot({ logger: options.logger }),
      // No readiness indicators registered by default
      // (docs/design/16-libs.md): an app opts in by passing its own here.
      HealthModule.forRoot(),
    ];
    const providers: Provider[] = [AppService];

    if (options.notification) {
      // The ledger is not optional: a notification service that cannot
      // record its sends is a misconfiguration, not a degraded mode.
      const prismaUrl = options.prismaUrl ?? options.notification.databaseUrl;
      imports.push(PrismaModule.forRoot({ url: prismaUrl }));
      providers.push(
        {
          provide: NOTIFICATION_CONFIG,
          useValue: options.notification,
        },
        {
          provide: Mailer,
          useFactory: (config: NotificationConfig) =>
            new Mailer({
              host: config.smtpHost,
              port: config.smtpPort,
              from: config.smtpFrom,
            }),
          inject: [NOTIFICATION_CONFIG],
        },
        NotificationService,
      );
    }
    if (options.rabbitUrl) {
      if (!options.notification) {
        throw new Error(
          'AppModule.forRoot: rabbitUrl requires the notification config',
        );
      }
      providers.push(
        { provide: OTP_COMMAND_RABBIT_URL, useValue: options.rabbitUrl },
        OtpCommandRunner,
        SalesEventsRunner,
      );
    }

    return {
      module: AppModule,
      imports,
      controllers: [AppController],
      providers,
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
