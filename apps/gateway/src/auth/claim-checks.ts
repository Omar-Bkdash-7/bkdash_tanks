import { ForbiddenException } from '@nestjs/common';
import type { Permission } from '@bkdash/common';
import type { AccessTokenClaims } from '@bkdash/contracts';

/**
 * Claims a request ASKS FOR in its own body, checked where the body is read.
 *
 * `RequirePermissions` answers "may this caller use this route". These two
 * privileges are a different question: `sales:write` is enough to create an
 * order or confirm an invoice, but not enough to write a *price by hand*
 * (`sales:override-price`) or to overrule the credit limit
 * (`sales:override-credit`) — the same document means something else when it
 * carries them.
 *
 * The check belongs here, in front of the RPC: authorization is the gateway's
 * (ADR-030), the service stores the price it is given and records the actor,
 * and the pricing functions must not grow a second opinion about claims
 * (08-sales.md rules 1 and 2). The service still receives `permissions` for the
 * one thing it *shapes* rather than authorizes — cost visibility (ADR-025).
 */
export function assertClaim(
  claims: AccessTokenClaims | undefined,
  permission: Permission,
  what: string,
): void {
  if (claims === undefined || !claims.permissions.includes(permission)) {
    throw new ForbiddenException({
      code: 'forbidden',
      message: `${what} requires ${permission}`,
    });
  }
}
