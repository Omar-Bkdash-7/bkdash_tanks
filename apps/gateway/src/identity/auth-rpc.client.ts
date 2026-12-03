import {
  BadGatewayException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { ZodType } from 'zod';
import { LOGGER, getCorrelationId } from '@bkdash/common';
import {
  AUTH_LOGOUT_RPC,
  AUTH_OTP_REQUEST_RPC,
  AUTH_OTP_VERIFY_RPC,
  AUTH_REFRESH_RPC,
  AUTH_REGISTER_RPC,
  AUTH_USER_CREATE_RPC,
  AUTH_USER_DELETE_RPC,
  AUTH_USER_SET_PERMISSIONS_RPC,
  AUTH_USER_SET_STATUS_RPC,
  AUTH_USERS_LIST_RPC,
  authLogoutMessageSchema,
  authLogoutResponseSchema,
  authOtpRequestMessageSchema,
  authOtpRequestResponseSchema,
  authOtpVerifyMessageSchema,
  authOtpVerifyResponseSchema,
  authRefreshMessageSchema,
  authRefreshResponseSchema,
  authRegisterMessageSchema,
  authRegisterResponseSchema,
  authUserCreateMessageSchema,
  authUserCreateResponseSchema,
  authUserDeleteMessageSchema,
  authUserDeleteResponseSchema,
  authUserSetPermissionsMessageSchema,
  authUserSetPermissionsResponseSchema,
  authUserSetStatusMessageSchema,
  authUserSetStatusResponseSchema,
  authUsersListMessageSchema,
  authUsersListResponseSchema,
  type AuthLogoutMessage,
  type AuthLogoutResponse,
  type AuthOtpRequestMessage,
  type AuthOtpRequestResponse,
  type AuthOtpVerifyMessage,
  type AuthOtpVerifyResponse,
  type AuthRefreshMessage,
  type AuthRefreshResponse,
  type AuthRegisterMessage,
  type AuthRegisterResponse,
  type AuthUserCreateMessage,
  type AuthUserCreateResponse,
  type AuthUserDeleteMessage,
  type AuthUserDeleteResponse,
  type AuthUserSetPermissionsMessage,
  type AuthUserSetPermissionsResponse,
  type AuthUserSetStatusMessage,
  type AuthUserSetStatusResponse,
  type AuthUsersListMessage,
  type AuthUsersListResponse,
} from '@bkdash/contracts';
import {
  MessagingSupervisor,
  RpcClient,
  type MessagingSession,
  type RpcRequestOptions,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { AUTH_RPC_TRANSPORT, GATEWAY_RABBIT_URL } from '../tokens.js';
import type { AuthRpcPort } from './auth-rpc.port.js';

/**
 * How long a gateway→auth request may take (ms). Covers a cold auth
 * handler doing a database transaction plus the ephemeral OTP publish; a
 * hung auth must fail the HTTP request, not pin the socket forever. The
 * shared `RpcClient` default is 5 s — auth's register/verify paths do more.
 */
const IDENTITY_RPC_TIMEOUT_MS = 10_000;

/**
 * The one method this adapter needs from `RpcClient` — the seam a unit spec
 * fakes without a broker (the same override spirit as the M1.8 throttler
 * storage).
 */
export interface AuthRpcTransport {
  request<T = unknown>(
    exchange: string,
    routingKey: string,
    payload: unknown,
    options?: RpcRequestOptions,
  ): Promise<T>;
}

/**
 * The gateway→auth RPC client of the identity routes (docs/tasks/m1.md
 * M1.9, docs/design/04-auth.md): ONE amqplib connection at bootstrap — the
 * same broker `GATEWAY_RABBITMQ_URL` that carries `auth.session.revoked` —
 * with its own channel, because the Direct Reply-To reply consumer must live
 * on the channel that publishes (docs/design/16-libs.md RPC convention).
 *
 * Payloads are parsed on BOTH sides of the wire: the outgoing message
 * through its contract schema (a malformed message is a gateway bug and
 * never reaches the broker), the reply through the response schema (a reply
 * that is not what this system mints is not data to trust). The
 * `correlationId` of the HTTP request rides the RPC, so auth's audit rows
 * and the gateway's log line share one id.
 *
 * Failure semantics, deliberately different per layer:
 * - no broker configured / no reply consumer yet → **503**
 *   `SERVICE_UNAVAILABLE` (the identity surface is not usable; the process
 *   itself is fine — health probes still answer);
 * - broker error, timeout, or an auth reply `{ error }` → **502**
 *   `BAD_GATEWAY` (the dependency failed, the request is not the problem);
 * - a reply violating the contract → **502** as well: an upstream that
 *   speaks another dialect must not be rendered to a client.
 */
@Injectable()
export class AuthRpcClient
  implements AuthRpcPort, OnApplicationBootstrap, OnApplicationShutdown
{
  private supervisor?: MessagingSupervisor;
  private transport?: AuthRpcTransport;

  constructor(
    @Optional()
    @Inject(AUTH_RPC_TRANSPORT)
    private readonly injectedTransport?: AuthRpcTransport,
    @Optional()
    @Inject(GATEWAY_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.injectedTransport) {
      // The host owns the channel (tests); no connection of ours to close.
      this.transport = this.injectedTransport;
      return;
    }
    if (!this.rabbitUrl) {
      // Brokerless boot: the health probes and the docs still answer, the
      // identity routes 503 until the broker is configured (M1.7's bare
      // boots and the M1.8 specs without RabbitMQ are legitimate).
      this.logger?.warn(
        { routes: 'identity' },
        'gateway.identity.broker_not_configured',
      );
      return;
    }

    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'gateway.identity',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the Direct Reply-To channel on one live connection. The supervisor
   * runs it again after a broker restart; while it is disconnected the
   * transport is undefined, so the identity routes answer 503 rather than
   * hanging on a channel that no longer exists.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'gateway.identity.channel_error');
    });

    const rpc = new RpcClient(channel, IDENTITY_RPC_TIMEOUT_MS);
    await rpc.start();
    this.transport = rpc;
    this.logger?.info({ routes: 'identity' }, 'gateway.identity.rpc_ready');

    return {
      stop: async () => {
        if (this.transport === rpc) {
          this.transport = undefined;
        }
        await rpc.stop().catch(() => undefined);
        // A channel killed by the broker never settles its close promise —
        // cap it (the M1.3 transport lesson, ephemeral.ts).
        await Promise.race([
          channel.close().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      },
    };
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.injectedTransport) {
      return; // Not ours to stop.
    }
    await this.supervisor?.stop().catch(() => undefined);
    this.supervisor = undefined;
    this.transport = undefined;
  }

  async register(message: AuthRegisterMessage): Promise<AuthRegisterResponse> {
    return this.call({
      queue: AUTH_REGISTER_RPC,
      request: authRegisterMessageSchema,
      payload: message,
      response: authRegisterResponseSchema,
    });
  }

  async requestOtp(message: AuthOtpRequestMessage): Promise<AuthOtpRequestResponse> {
    return this.call({
      queue: AUTH_OTP_REQUEST_RPC,
      request: authOtpRequestMessageSchema,
      payload: message,
      response: authOtpRequestResponseSchema,
    });
  }

  async verifyOtp(message: AuthOtpVerifyMessage): Promise<AuthOtpVerifyResponse> {
    return this.call({
      queue: AUTH_OTP_VERIFY_RPC,
      request: authOtpVerifyMessageSchema,
      payload: message,
      response: authOtpVerifyResponseSchema,
    });
  }

  async refresh(message: AuthRefreshMessage): Promise<AuthRefreshResponse> {
    return this.call({
      queue: AUTH_REFRESH_RPC,
      request: authRefreshMessageSchema,
      payload: message,
      response: authRefreshResponseSchema,
    });
  }

  async logout(message: AuthLogoutMessage): Promise<AuthLogoutResponse> {
    return this.call({
      queue: AUTH_LOGOUT_RPC,
      request: authLogoutMessageSchema,
      payload: message,
      response: authLogoutResponseSchema,
    });
  }

  async createUser(message: AuthUserCreateMessage): Promise<AuthUserCreateResponse> {
    return this.call({
      queue: AUTH_USER_CREATE_RPC,
      request: authUserCreateMessageSchema,
      payload: message,
      response: authUserCreateResponseSchema,
    });
  }

  async deleteAccount(message: AuthUserDeleteMessage): Promise<AuthUserDeleteResponse> {
    return this.call({
      queue: AUTH_USER_DELETE_RPC,
      request: authUserDeleteMessageSchema,
      payload: message,
      response: authUserDeleteResponseSchema,
    });
  }

  async setPermissions(
    message: AuthUserSetPermissionsMessage,
  ): Promise<AuthUserSetPermissionsResponse> {
    return this.call({
      queue: AUTH_USER_SET_PERMISSIONS_RPC,
      request: authUserSetPermissionsMessageSchema,
      payload: message,
      response: authUserSetPermissionsResponseSchema,
    });
  }

  async setStatus(
    message: AuthUserSetStatusMessage,
  ): Promise<AuthUserSetStatusResponse> {
    return this.call({
      queue: AUTH_USER_SET_STATUS_RPC,
      request: authUserSetStatusMessageSchema,
      payload: message,
      response: authUserSetStatusResponseSchema,
    });
  }

  async listUsers(message: AuthUsersListMessage): Promise<AuthUsersListResponse> {
    return this.call({
      queue: AUTH_USERS_LIST_RPC,
      request: authUsersListMessageSchema,
      payload: message,
      response: authUsersListResponseSchema,
    });
  }

  /**
   * One request/reply round trip: validate out, send, validate in. The
   * generic keeps the caller's contract type — the schemas are the runtime
   * guard, the signatures the compile-time one.
   */
  private async call<T>(options: {
    queue: string;
    request: ZodType;
    payload: unknown;
    response: ZodType;
  }): Promise<T> {
    const transport = this.transport;
    if (transport === undefined) {
      throw new ServiceUnavailableException('Identity service unavailable');
    }

    const payload = options.request.parse(options.payload);
    const correlationId = getCorrelationId();

    let reply: unknown;
    try {
      reply = await transport.request('', options.queue, payload, {
        ...(correlationId ? { correlationId } : {}),
        timeoutMs: IDENTITY_RPC_TIMEOUT_MS,
      });
    } catch (error) {
      this.logger?.warn(
        {
          queue: options.queue,
          err: error instanceof Error ? error.message : String(error),
        },
        'gateway.identity.rpc_failed',
      );
      throw new BadGatewayException('Identity request failed');
    }

    const parsed = options.response.safeParse(reply);
    if (!parsed.success) {
      this.logger?.error(
        {
          queue: options.queue,
          issues: parsed.error.issues.map(
            (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
          ),
        },
        'gateway.identity.contract_violation',
      );
      throw new BadGatewayException('Identity response contract violation');
    }
    return parsed.data as T;
  }
}
