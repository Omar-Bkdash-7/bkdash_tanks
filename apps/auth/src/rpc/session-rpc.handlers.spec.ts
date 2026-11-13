import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { SessionRpcHandlers } from './session-rpc.handlers.js';
import type { SessionService } from '../session/session.service.js';

/** A SessionService double whose `rotate`/`logout` answers are injected. */
function makeSessions(outcomes: {
  rotate?: unknown;
  logout?: unknown;
}): SessionService & {
  rotate: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
} {
  const sessions = {
    rotate: vi.fn(async () => outcomes.rotate),
    logout: vi.fn(async () => outcomes.logout),
  };
  return sessions as unknown as SessionService & {
    rotate: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
  };
}

function makeLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as Logger;
}

const VALID_REFRESH = { refreshToken: 'x'.repeat(64) };

describe('SessionRpcHandlers — auth.refresh / auth.logout', () => {
  it('a rotated outcome maps to the full success shape', async () => {
    const sessions = makeSessions({
      rotate: {
        status: 'rotated',
        accessToken: 'acc.jwt',
        refreshToken: 'ref.jwt',
        expiresInSeconds: 900,
      },
    });
    const handlers = new SessionRpcHandlers({
      sessions: sessions as unknown as SessionService,
      logger: makeLogger(),
    });

    const response = await handlers.handleRefresh(
      { ...VALID_REFRESH, ip: '203.0.113.7', userAgent: 'UA' },
      { correlationId: 'corr-r' },
    );

    expect(response).toEqual({
      ok: true,
      accessToken: 'acc.jwt',
      refreshToken: 'ref.jwt',
      tokenType: 'Bearer',
      expiresInSeconds: 900,
    });
    // The context rides into the rotation (trace continuity).
    expect(sessions.rotate).toHaveBeenCalledWith(VALID_REFRESH.refreshToken, {
      ip: '203.0.113.7',
      userAgent: 'UA',
      correlationId: 'corr-r',
    });
  });

  it('invalid and reuse map to the closed failure union', async () => {
    const handlers = new SessionRpcHandlers({
      sessions: makeSessions({ rotate: { status: 'invalid' } }) as unknown as SessionService,
      logger: makeLogger(),
    });
    expect(await handlers.handleRefresh(VALID_REFRESH)).toEqual({
      ok: false,
      reason: 'invalid',
    });

    const reused = new SessionRpcHandlers({
      sessions: makeSessions({ rotate: { status: 'reuse' } }) as unknown as SessionService,
      logger: makeLogger(),
    });
    // Reuse is reported as revoked — the family is already gone.
    expect(await reused.handleRefresh(VALID_REFRESH)).toEqual({
      ok: false,
      reason: 'revoked',
    });
  });

  it('logout answers the constant { ok: true } whatever the outcome', async () => {
    for (const status of ['revoked', 'noop']) {
      const sessions = makeSessions({ logout: { status } });
      const handlers = new SessionRpcHandlers({
        sessions: sessions as unknown as SessionService,
        logger: makeLogger(),
      });

      expect(await handlers.handleLogout(VALID_REFRESH)).toEqual({ ok: true });
      expect(sessions.logout).toHaveBeenCalledWith(VALID_REFRESH.refreshToken, {
        ip: undefined,
        userAgent: undefined,
        correlationId: undefined,
      });
    }
  });

  it('malformed messages are contract violations, not silent failures', async () => {
    const handlers = new SessionRpcHandlers({
      sessions: makeSessions({}) as unknown as SessionService,
      logger: makeLogger(),
    });

    await expect(handlers.handleRefresh({ refreshToken: 'short' })).rejects.toThrow();
    await expect(handlers.handleRefresh({})).rejects.toThrow();
    await expect(handlers.handleLogout({ nope: true })).rejects.toThrow();
  });
});
