import {
  AUTH_USER_DELETED_EVENT,
  makeEventEnvelope,
  newEventId,
  parseUserDeleteMessage,
  type AuthUserDeleteResponse,
} from '@bkdash/contracts';
import type { OutboxService } from '@bkdash/outbox';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { Logger } from 'pino';
import type { Prisma } from '../generated/prisma/client.js';
import type { SessionService } from '../session/session.service.js';

/** Structural surface the deletion needs (tx or client). */
type DbClient = Pick<
  Prisma.TransactionClient,
  'user' | 'userPermission' | 'authEvent' | 'refreshToken'
> & {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

export interface AccountRpcHandlersOptions {
  prisma: DbClient;
  sessions: SessionService;
  outbox: OutboxService;
  logger?: Logger;
}

/**
 * `auth.user.delete` (P0.8): the server half of `DELETE /v1/me`.
 *
 * A customer account is ANONYMISED, never deleted: the `users` row keeps its
 * id (every ledger/document reference is a soft id), but its credentials and
 * PII are replaced by stable placeholders, every session is revoked, and the
 * row is SUSPENDED so no OTP can ever land on it again. The financial rows
 * live in other services and are untouched; `auth.user.deleted.v1` tells
 * sales to anonymise its own customer master row.
 *
 * The whole change is ONE transaction: the anonymised row, the revoked
 * sessions, the scrubbed audit addresses, the deletion event and its outbox
 * row commit together. A half-erased account would be worse than either
 * outcome.
 *
 * Only a CUSTOMER may erase itself here. STAFF and ADMIN accounts are retired
 * through user management: deleting the last admin from the customer app
 * would lock the tenant out.
 */
export class AccountRpcHandlers {
  private readonly prisma: DbClient;
  private readonly sessions: SessionService;
  private readonly outbox: OutboxService;
  private readonly logger?: Logger;

  constructor(options: AccountRpcHandlersOptions) {
    this.prisma = options.prisma;
    this.sessions = options.sessions;
    this.outbox = options.outbox;
    this.logger = options.logger;
  }

  async handleDelete(raw: unknown, ctx: RpcHandlerContext = {}): Promise<AuthUserDeleteResponse> {
    const message = parseUserDeleteMessage(raw);

    const target = await this.prisma.user.findUnique({
      where: { id: message.userId },
      select: { id: true, role: true, email: true },
    });
    if (target === null) {
      return { ok: false, reason: 'not_found' };
    }
    if (target.role !== 'CUSTOMER') {
      this.logger?.warn(
        { rpc: 'auth.user.delete', userId: target.id, role: target.role },
        'auth.user.delete_refused',
      );
      return { ok: false, reason: 'forbidden' };
    }

    const email = erasedEmail(target.id);
    // A retried delivery (or an operator re-running the RPC) finds the stable
    // placeholders already in place: answer ok without a second event.
    if (target.email === email) {
      return { ok: true };
    }

    const phone = erasedPhone(target.id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: target.id },
        data: {
          email,
          phone,
          fullName: 'Deleted user',
          status: 'SUSPENDED',
          emailVerifiedAt: null,
          lastLoginAt: null,
        },
      });

      // A CUSTOMER holds no permission rows by design; removing them is the
      // belt for a row granted before the role rules tightened.
      await tx.userPermission.deleteMany({ where: { userId: target.id } });

      // Audit rows survive for security (login history), but the address they
      // copied is PII and goes.
      await tx.authEvent.updateMany({
        where: { userId: target.id },
        data: { email: null },
      });

      const revokedSessions = await this.sessions.revokeAllSessions(tx, target.id, {
        ip: message.ip,
        userAgent: message.userAgent,
        correlationId: ctx.correlationId,
      });

      // Session rows keep the revocation fact (and expire on their own), not
      // the device fingerprints that identify the person.
      await tx.refreshToken.updateMany({
        where: { userId: target.id },
        data: { userAgent: null, ip: null, deviceName: null },
      });

      await tx.authEvent.create({
        data: {
          userId: target.id,
          email: null,
          type: 'ACCOUNT_DELETED',
          ip: message.ip ?? null,
          userAgent: message.userAgent ?? null,
          metadata: { revokedSessions } as Prisma.InputJsonValue,
        },
      });

      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: AUTH_USER_DELETED_EVENT,
          version: 1,
          producer: 'auth',
          occurredAt: now.toISOString(),
          correlationId: ctx.correlationId ?? newEventId(),
          actor: { userId: target.id },
          data: { userId: target.id },
        }),
        { aggregateType: 'User', aggregateId: target.id },
      );
    });

    this.logger?.info({ rpc: 'auth.user.delete', outcome: 'anonymised' }, 'auth.user.deleted');
    return { ok: true };
  }
}

/**
 * Stable, non-routable placeholders. `.invalid` is reserved by RFC 2606, and
 * a leading `0` is not a valid E.164 country code, so neither can collide
 * with a real registration while both stay unique per user id.
 */
function erasedEmail(userId: string): string {
  return `deleted-${userId}@deleted.invalid`;
}

function erasedPhone(userId: string): string {
  const digits = BigInt(`0x${userId.replaceAll('-', '')}`).toString();
  return `+0${digits.slice(-14).padStart(14, '0')}`;
}
