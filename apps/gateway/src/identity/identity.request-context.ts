import { UnauthorizedException } from '@nestjs/common';
import type { AccessTokenClaims } from '@bkdash/contracts';
import type { Request } from 'express';

/** The contract cap on `userAgent` (docs/design/04-auth.md `auth_events`). */
const USER_AGENT_MAX = 300;

/**
 * The audit context of a public identity route (docs/tasks/m1.md M1.9):
 * `ip`/`userAgent` ride the auth RPC message so the `auth_events` rows carry
 * the same trail the gateway logs. The user agent is CAPPED at the
 * contract's limit here — a long header is noise, not a client error, and it
 * must not turn a login into a 500 at the contract boundary.
 */
export function requestContext(request: Request): {
  ip?: string;
  userAgent?: string;
} {
  const userAgent = request.headers?.['user-agent'];
  return {
    ...(request.ip ? { ip: request.ip } : {}),
    ...(typeof userAgent === 'string'
      ? { userAgent: userAgent.slice(0, USER_AGENT_MAX) }
      : {}),
  };
}

/**
 * The actor of an ADMIN route: the verified token's `sub`, never a body
 * field (auth re-verifies the role from its own database — the broker is not
 * a trust boundary). The JWT guard already guarantees the claims; the throw
 * is the belt against a route that lost its guard.
 */
export function actorOf(claims: AccessTokenClaims | undefined): {
  userId: string;
} {
  if (!claims) {
    throw new UnauthorizedException({
      code: 'missing_token',
      message: 'Missing bearer token',
    });
  }
  return { userId: claims.sub };
}
