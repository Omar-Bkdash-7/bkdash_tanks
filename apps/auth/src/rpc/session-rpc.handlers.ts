import {
  parseLogoutMessage,
  parseRefreshMessage,
  type AuthLogoutResponse,
  type AuthRefreshResponse,
} from '@bkdash/contracts';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { Logger } from 'pino';
import type { SessionService } from '../session/session.service.js';

export interface SessionRpcHandlersOptions {
  sessions: SessionService;
  logger?: Logger;
}

/**
 * The handlers behind the `auth.refresh` and `auth.logout` queues
 * (docs/tasks/m1.md M1.5; docs/design/04-auth.md session rule 5):
 *
 * - `auth.refresh` rotates on every use and answers the NEW pair; a reused
 *   (rotated/revoked) token answers `revoked` — the whole family is already
 *   revoked and the theft was audited.
 * - `auth.logout` revokes the whole session family and emits
 *   `auth.session.revoked`; unknown or stale tokens answer the constant
 *   `{ ok: true }` — logout is idempotent and leaks nothing (the OTP rule 3
 *   discipline applied to logouts).
 */
export class SessionRpcHandlers {
  private readonly sessions: SessionService;
  private readonly logger?: Logger;

  constructor(options: SessionRpcHandlersOptions) {
    this.sessions = options.sessions;
    this.logger = options.logger;
  }

  async handleRefresh(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthRefreshResponse> {
    const message = parseRefreshMessage(raw);
    const outcome = await this.sessions.rotate(message.refreshToken, {
      ip: message.ip,
      userAgent: message.userAgent,
      correlationId: ctx.correlationId,
    });

    switch (outcome.status) {
      case 'rotated':
        return {
          ok: true,
          accessToken: outcome.accessToken,
          refreshToken: outcome.refreshToken,
          tokenType: 'Bearer',
          expiresInSeconds: outcome.expiresInSeconds,
        };
      case 'invalid':
        this.logger?.debug(
          { rpc: 'auth.refresh', outcome: 'invalid' },
          'auth.refresh.handled',
        );
        return { ok: false, reason: 'invalid' };
      case 'reuse':
        // The family is gone; say so plainly.
        return { ok: false, reason: 'revoked' };
    }
  }

  async handleLogout(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthLogoutResponse> {
    const message = parseLogoutMessage(raw);
    const outcome = await this.sessions.logout(message.refreshToken, {
      ip: message.ip,
      userAgent: message.userAgent,
      correlationId: ctx.correlationId,
    });

    this.logger?.info(
      { rpc: 'auth.logout', outcome: outcome.status },
      'auth.logout.handled',
    );
    return { ok: true };
  }
}
