import { Inject, Injectable, Optional } from '@nestjs/common';
import { LOGGER } from '@bkdash/common';
import {
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  OTP_SEND_COMMAND,
  newEventId,
} from '@bkdash/contracts';
import { publishEphemeralCommand, RpcServer } from '@bkdash/messaging';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import type { OtpConfig } from '../config/otp.config.js';
import { OTP_CONFIG } from '../otp/otp.tokens.js';
import { OtpService } from '../otp/otp.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TokenService } from '../token/token.service.js';
import { OtpRpcHandlers, type OtpCommandPublisher } from './otp-rpc.handlers.js';

/** DI tokens wired by AppModule (the values Nest cannot resolve alone). */
export const TOKEN_SERVICE = Symbol('bkdash.auth.token.service');
/** The RabbitMQ URL serving the `auth.otp.*` queues (optional → brokerless). */
export const AUTH_RPC_RABBIT_URL = Symbol('bkdash.auth.rpc.rabbitUrl');

/**
 * Runs the `auth.otp.request` / `auth.otp.verify` RPC queues for the
 * lifetime of the app (docs/tasks/m1.md M1.4): one amqplib connection +
 * channel at bootstrap, `RpcServer.serve` per queue, and the ephemeral OTP
 * command published through the same channel. A missing broker token makes
 * it a no-op — bare boots (the generated e2e, unit tests) are legitimate.
 */
@Injectable()
export class AuthRpcRunner {
  private connection?: ChannelModel;
  private channel?: Channel;
  private consumerTags: string[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    @Inject(OTP_CONFIG) private readonly otpConfig: OtpConfig,
    @Inject(TOKEN_SERVICE) private readonly tokens: TokenService,
    @Optional() @Inject(AUTH_RPC_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.rabbitUrl) {
      return; // Brokerless boot.
    }
    this.connection = await amqp.connect(this.rabbitUrl);
    this.connection.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'auth.rpc.connection_error');
    });
    this.channel = await this.connection.createChannel();
    this.channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'auth.rpc.channel_error');
    });

    const channel = this.channel;
    const publishOtp: OtpCommandPublisher = async (command, ttlMs) => {
      await publishEphemeralCommand(channel, OTP_SEND_COMMAND, command, {
        ttlMs,
        correlationId: command.correlationId,
        messageId: newEventId(),
      });
    };

    const handlers = new OtpRpcHandlers({
      prisma: this.prisma,
      otp: this.otp,
      otpConfig: this.otpConfig,
      tokens: this.tokens,
      publishOtp,
      ...(this.logger ? { logger: this.logger } : {}),
    });

    const server = new RpcServer(channel);
    this.consumerTags.push(
      await server.serve(AUTH_OTP_REQUEST_RPC, (raw) => handlers.handleRequest(raw)),
    );
    this.consumerTags.push(
      await server.serve(AUTH_OTP_VERIFY_RPC, (raw) => handlers.handleVerify(raw)),
    );

    this.logger?.info(
      { queues: [AUTH_OTP_REQUEST_RPC, AUTH_OTP_VERIFY_RPC] },
      'auth.rpc.serving',
    );
  }

  async onApplicationShutdown(): Promise<void> {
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
    await this.connection?.close().catch(() => undefined);
  }
}
