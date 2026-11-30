import {
  BadGatewayException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { LOGGER, getCorrelationId } from '@bkdash/common';
import {
  MessagingSupervisor,
  RpcClient,
  type MessagingSession,
  type RpcRequestOptions,
} from '@bkdash/messaging';
import type { ChannelModel } from 'amqplib';
import type { Logger as PinoLogger } from 'pino';
import { DOMAIN_RPC_TRANSPORT, GATEWAY_RABBIT_URL } from '../tokens.js';
import {
  DomainRpcTimeoutException,
  type DomainRpcCall,
  type DomainRpcPort,
} from './domain-rpc.port.js';

/**
 * A purchase invoice's create/confirm crosses into inventory
 * (`inventory.items.resolve`) before it answers, so the stock routes need
 * more than the RPC default of 5 s.
 */
const DOMAIN_RPC_TIMEOUT_MS = 15_000;

/** The seam a unit spec fakes without a broker (the auth client's pattern). */
export interface DomainRpcTransport {
  request<T = unknown>(
    exchange: string,
    routingKey: string,
    payload: unknown,
    options?: RpcRequestOptions,
  ): Promise<T>;
}

/**
 * The gateway→inventory/procurement client (M2.11, 12-events.md "synchronous
 * requests"): ONE amqplib connection with its own channel, because the Direct
 * Reply-To consumer must live on the channel that publishes
 * (16-libs.md, the RPC convention).
 *
 * Payloads are parsed on both sides: a malformed outgoing message is a
 * gateway bug and never reaches the broker (400-class failure surfaced as
 * 502, since the client's body was already validated), and a reply that is
 * not what the contracts mint is a 502 rather than data to trust.
 *
 * Failure semantics, the auth client's: no broker or no reply consumer →
 * 503; broker error, timeout or a contract violation → 502. A business
 * refusal (`{ ok: false, reason }`) is a normal typed answer; the controller
 * maps it to HTTP.
 */
@Injectable()
export class DomainRpcClient
  implements DomainRpcPort, OnApplicationBootstrap, OnApplicationShutdown
{
  private supervisor?: MessagingSupervisor;
  private transport?: DomainRpcTransport;

  constructor(
    @Optional()
    @Inject(DOMAIN_RPC_TRANSPORT)
    private readonly injectedTransport?: DomainRpcTransport,
    @Optional()
    @Inject(GATEWAY_RABBIT_URL)
    private readonly rabbitUrl?: string,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.injectedTransport) {
      this.transport = this.injectedTransport;
      return;
    }
    if (!this.rabbitUrl) {
      this.logger?.warn(
        { routes: 'domain' },
        'gateway.domain.broker_not_configured',
      );
      return;
    }

    const supervisor = new MessagingSupervisor({
      url: this.rabbitUrl,
      scope: 'gateway.domain',
      ...(this.logger ? { logger: this.logger } : {}),
      session: (connection) => this.open(connection),
    });
    this.supervisor = supervisor;
    await supervisor.start();
  }

  /**
   * Opens the Direct Reply-To channel on one live connection; the supervisor
   * re-runs it after a broker restart. While disconnected the transport is
   * undefined, so the domain routes answer 503 instead of publishing into a
   * dead channel.
   */
  private async open(connection: ChannelModel): Promise<MessagingSession> {
    const channel = await connection.createChannel();
    channel.on('error', (err: Error) => {
      this.logger?.error({ err: err.message }, 'gateway.domain.channel_error');
    });

    const rpc = new RpcClient(channel, DOMAIN_RPC_TIMEOUT_MS);
    await rpc.start();
    this.transport = rpc;
    this.logger?.info({ routes: 'domain' }, 'gateway.domain.rpc_ready');

    return {
      stop: async () => {
        if (this.transport === rpc) {
          this.transport = undefined;
        }
        await rpc.stop().catch(() => undefined);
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

  async call<T>(options: DomainRpcCall): Promise<T> {
    const transport = this.transport;
    if (transport === undefined) {
      throw new ServiceUnavailableException('Inventory service unavailable');
    }

    const payload = options.request.parse(options.payload);
    const correlationId = getCorrelationId();

    const timeoutMs = options.timeoutMs ?? DOMAIN_RPC_TIMEOUT_MS;
    let reply: unknown;
    try {
      reply = await transport.request('', options.queue, payload, {
        ...(correlationId ? { correlationId } : {}),
        timeoutMs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        { queue: options.queue, err: message },
        'gateway.domain.rpc_failed',
      );
      // The RpcClient rejects a missed reply with that message (rpc-client.ts);
      // keeping it apart lets the dashboard name a slow service a timeout
      // instead of lumping it in with a broken one (M5.9.2).
      if (/timeout/i.test(message)) {
        throw new DomainRpcTimeoutException();
      }
      throw new BadGatewayException('Domain request failed');
    }

    const parsed = options.response.safeParse(reply);
    if (!parsed.success) {
      this.logger?.error(
        {
          queue: options.queue,
          issues: parsed.error.issues.map(
            (issue) =>
              `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
          ),
        },
        'gateway.domain.contract_violation',
      );
      throw new BadGatewayException('Domain response contract violation');
    }
    return parsed.data as T;
  }

  /**
   * As {@link call}, for a route whose documented HTTP body is the reply
   * WITHOUT its `ok` discriminator.
   *
   * `ok` exists so one schema can describe a service answer and a refusal on
   * the broker alike. The published model for a list or a statement is the
   * success branch minus `ok`, and a client generated from that model has
   * nowhere to put the extra field — so returning the raw reply puts on the
   * wire something the contract does not describe (harmless to a tolerant
   * parser, a lie to anyone reading the contract).
   *
   * Removing it at the seam every route already crosses keeps the rule in one
   * documented place instead of twenty controllers remembering it, and the
   * `Omit` return type makes the omission part of the route's own signature.
   *
   * Refusals never reach here: a controller maps `{ ok: false, reason }`
   * through `throwRefusal` first.
   */
  async callWithoutOk<T extends { ok: boolean }>(
    options: DomainRpcCall,
  ): Promise<Omit<T, 'ok'>> {
    const reply = await this.call<T>(options);
    const { ok: _ok, ...body } = reply;
    return body;
  }
}
