import { createHash } from 'node:crypto';
import {
  AUTH_SESSION_REVOKED_EVENT,
  makeEventEnvelope,
  newEventId,
} from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import type { Logger } from 'pino';
import type { Prisma } from '../generated/prisma/client.js';
import type { RefreshConfig } from './session.config.js';
import { resolveUserPermissions } from './permissions.js';
import type { TokenService } from '../token/token.service.js';

/** Structural surface of a Prisma client or interactive transaction. */
type DbClient = Pick<
  Prisma.TransactionClient,
  'refreshToken' | 'authEvent' | 'user' | 'userPermission'
> & {
  /** The interactive-transaction form (the outer client provides it). */
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

/** Trace context of the RPC request that caused the session operation. */
export interface SessionRequestContext {
  ip?: string;
  userAgent?: string;
  /** The RPC request's correlationId — propagated into emitted events. */
  correlationId?: string;
  /** The acting user (e.g. the ADMIN suspending someone else). */
  actorId?: string;
}

export interface StartedSession {
  /** The first refresh token of a NEW rotation family (JWT, `jti` = row id). */
  refreshToken: string;
  familyId: string;
}

export type RotateOutcome =
  | {
      status: 'rotated';
      accessToken: string;
      refreshToken: string;
      expiresInSeconds: number;
    }
  /** Bad signature, unknown row, expired, mid-rotation inconsistency. */
  | { status: 'invalid' }
  /** Reuse of a rotated/revoked token — the whole family is now revoked. */
  | { status: 'reuse' };

export type LogoutOutcome =
  /** The session (the whole family) was revoked and the event emitted. */
  | { status: 'revoked' }
  /** Nothing to do — unknown, stale or already-revoked token; NO event. */
  | { status: 'noop' };

/**
 * The session engine of the auth service (docs/design/04-auth.md session
 * rule 5 and the `refresh_tokens` table): the refresh token rotates on
 * EVERY use, only its SHA-256 is stored, and reuse of a rotated/revoked
 * token means possible theft — the whole family is revoked,
 * `TOKEN_REUSE_DETECTED` is audited and `auth.session.revoked` is emitted
 * (through the transactional outbox, atomic with the revocation).
 *
 * The refresh token is a JWT whose `jti` EQUALS the row id (the design's
 * "id = JWT jti") and whose `fam` claim names the rotation family; `sid`
 * binds the family to the session minted at login. Verification is by
 * signature first — the hash comparison then proves the EXACT bytes were
 * once issued (a regenerated-with-same-jti forgery fails it).
 */
export class SessionService {
  private readonly prisma: DbClient;
  private readonly tokens: TokenService;
  private readonly refreshConfig: RefreshConfig;
  private readonly outbox: OutboxService;
  private readonly logger?: Logger;

  constructor(options: {
    prisma: DbClient;
    tokens: TokenService;
    refreshConfig: RefreshConfig;
    outbox: OutboxService;
    logger?: Logger;
  }) {
    this.prisma = options.prisma;
    this.tokens = options.tokens;
    this.refreshConfig = options.refreshConfig;
    this.outbox = options.outbox;
    this.logger = options.logger;
  }

  /**
   * Opens the FIRST refresh token of a new rotation family. Call inside the
   * login transaction (`tx`) so the session row commits atomically with the
   * activation and audit rows.
   */
  async startSession(
    db: DbClient,
    input: { userId: string; sid: string } & SessionRequestContext,
  ): Promise<StartedSession> {
    const jti = newEventId();
    const familyId = newEventId();
    const refreshToken = await this.tokens.signRefreshToken({
      sub: input.userId,
      sid: input.sid,
      familyId,
      jti,
      ttlSeconds: this.refreshConfig.ttlSeconds,
    });

    await db.refreshToken.create({
      data: {
        id: jti,
        userId: input.userId,
        familyId,
        tokenHash: sha256(refreshToken),
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
        expiresAt: new Date(Date.now() + this.refreshConfig.ttlSeconds * 1000),
      },
    });

    this.logger?.debug(
      { rpc: 'auth.otp.verify', outcome: 'session_started' },
      'auth.session.started',
    );
    return { refreshToken, familyId };
  }

  /**
   * One rotation (rule 5): the presented token dies (revokedAt +
   * replacedById + lastUsedAt) and a fresh one joins the SAME family with a
   * fresh `jti`. The old row's revocation is a conditional update — losing
   * that race means another request rotated first, i.e. the presented token
   * is revoked now, i.e. REUSE by the letter of the rule.
   *
   * The fresh ACCESS token re-resolves role and permissions from the
   * database so permission changes propagate at the next refresh without
   * waiting for a re-login. A suspended user can refresh nothing.
   */
  async rotate(
    presentedToken: string,
    ctx: SessionRequestContext = {},
  ): Promise<RotateOutcome> {
    let claims: Awaited<
      ReturnType<TokenService['verifyRefreshToken']>
    >;
    try {
      claims = await this.tokens.verifyRefreshToken(presentedToken);
    } catch {
      return { status: 'invalid' };
    }

    const row = await this.prisma.refreshToken.findUnique({
      where: { id: claims.jti },
    });
    if (
      row === null ||
      row.userId !== claims.sub ||
      row.familyId !== claims.familyId
    ) {
      return { status: 'invalid' };
    }

    // Reuse of a revoked token, or bytes that were never issued under this
    // jti: possible theft — revoke the whole family (rule 5).
    if (row.revokedAt !== null || row.tokenHash !== sha256(presentedToken)) {
      await this.revokeFamily(claims, 'TOKEN_REUSE_DETECTED', ctx, {
        familyId: claims.familyId,
        jti: claims.jti,
      });
      this.logger?.warn(
        { rpc: 'auth.refresh', outcome: 'reuse_detected' },
        'auth.session.reuse_detected',
      );
      return { status: 'reuse' };
    }

    const newJti = newEventId();
    const newToken = await this.tokens.signRefreshToken({
      sub: claims.sub,
      sid: claims.sid,
      familyId: claims.familyId,
      jti: newJti,
      ttlSeconds: this.refreshConfig.ttlSeconds,
    });
    const now = new Date();

    const rotated = await this.prisma.$transaction(async (tx) => {
      // Conditional revocation: count 0 = someone rotated/revoke-first.
      const updated = await tx.refreshToken.updateMany({
        where: { id: claims.jti, revokedAt: null },
        data: {
          revokedAt: now,
          lastUsedAt: now,
          replacedById: newJti,
        },
      });
      if (updated.count !== 1) {
        return false;
      }
      await tx.refreshToken.create({
        data: {
          id: newJti,
          userId: claims.sub,
          familyId: claims.familyId,
          tokenHash: sha256(newToken),
          ip: ctx.ip ?? null,
          userAgent: ctx.userAgent ?? null,
          expiresAt: new Date(
            now.getTime() + this.refreshConfig.ttlSeconds * 1000,
          ),
        },
      });
      return true;
    });

    if (!rotated) {
      // Lost the race: the token is revoked now — this IS reuse.
      await this.revokeFamily(claims, 'TOKEN_REUSE_DETECTED', ctx, {
        familyId: claims.familyId,
        jti: claims.jti,
      });
      this.logger?.warn(
        { rpc: 'auth.refresh', outcome: 'reuse_detected' },
        'auth.session.reuse_detected',
      );
      return { status: 'reuse' };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: claims.sub },
      select: { id: true, role: true, status: true },
    });
    if (user === null || user.status === 'SUSPENDED') {
      // A deleted or suspended account keeps no sessions: the family dies
      // silently (no theft audit — M1.6's suspension flow owns the
      // `auth.session.revoked { userId }` emission).
      await this.prisma.refreshToken.updateMany({
        where: { familyId: claims.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { status: 'invalid' };
    }

    const permissions = await resolveUserPermissions(
      this.prisma,
      claims.sub,
      user.role,
    );
    const issued = await this.tokens.sign({
      sub: claims.sub,
      role: user.role,
      permissions,
      sid: claims.sid,
    });

    this.logger?.info(
      {
        rpc: 'auth.refresh',
        outcome: 'rotated',
        role: user.role,
        permissionCount: permissions.length,
      },
      'auth.session.rotated',
    );
    return {
      status: 'rotated',
      accessToken: issued.accessToken,
      refreshToken: newToken,
      expiresInSeconds: issued.expiresInSeconds,
    };
  }

  /**
   * Logout = revoke the WHOLE session (every family member), audit `LOGOUT`
   * and emit `auth.session.revoked { sid }` — atomically, through the
   * outbox. Unknown, stale or already-revoked tokens are a no-op with NO
   * event (logout must not leak session state, and a stale logout from a
   * second tab is normal client behavior — NOT reuse detection).
   */
  async logout(
    presentedToken: string,
    ctx: SessionRequestContext = {},
  ): Promise<LogoutOutcome> {
    let claims: Awaited<ReturnType<TokenService['verifyRefreshToken']>>;
    try {
      claims = await this.tokens.verifyRefreshToken(presentedToken);
    } catch {
      return { status: 'noop' };
    }

    const row = await this.prisma.refreshToken.findUnique({
      where: { id: claims.jti },
    });
    if (
      row === null ||
      row.userId !== claims.sub ||
      row.familyId !== claims.familyId ||
      row.revokedAt !== null ||
      row.tokenHash !== sha256(presentedToken)
    ) {
      return { status: 'noop' };
    }

    await this.revokeFamily(claims, 'LOGOUT', ctx, {});
    this.logger?.info(
      { rpc: 'auth.logout', outcome: 'revoked' },
      'auth.session.logged_out',
    );
    return { status: 'revoked' };
  }

  /**
   * Revokes every live row of the family, writes the audit row and emits
   * `auth.session.revoked { sid }` — one transaction, the outbox row
   * committing with the revocation it describes.
   */
  private async revokeFamily(
    claims: { sub: string; sid: string; familyId: string },
    auditType: 'TOKEN_REUSE_DETECTED' | 'LOGOUT',
    ctx: SessionRequestContext,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.refreshToken.updateMany({
        where: { familyId: claims.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.authEvent.create({
        data: {
          userId: claims.sub,
          email: null,
          type: auditType,
          ip: ctx.ip ?? null,
          userAgent: ctx.userAgent ?? null,
          metadata: metadata as Prisma.InputJsonValue,
        },
      });
      await this.outbox.add(
        tx,
        makeEventEnvelope({
          type: AUTH_SESSION_REVOKED_EVENT,
          version: 1,
          producer: 'auth',
          occurredAt: now.toISOString(),
          correlationId: ctx.correlationId ?? newEventId(),
          actor: { userId: claims.sub },
          data: { sid: claims.sid },
        }),
        { aggregateType: 'User', aggregateId: claims.sub },
      );
    });
  }

  /**
   * M1.6 suspension: revokes EVERY live refresh token of the user and
   * emits `auth.session.revoked { userId }` (the user-wide variant of the
   * contract) — INSIDE the CALLER's transaction, so the status change and
   * the revocation commit atomically. The STATUS_CHANGED audit row is the
   * caller's (the status change owns it); this method owns the revocation
   * and its event. Returns the number of rows revoked.
   */
  async revokeAllSessions(
    db: Prisma.TransactionClient,
    userId: string,
    ctx: SessionRequestContext = {},
  ): Promise<number> {
    const now = new Date();
    const revoked = await db.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
    await this.outbox.add(
      db,
      makeEventEnvelope({
        type: AUTH_SESSION_REVOKED_EVENT,
        version: 1,
        producer: 'auth',
        occurredAt: now.toISOString(),
        correlationId: ctx.correlationId ?? newEventId(),
        // The ADMIN performed the suspension — the actor is theirs, the
        // aggregate is the suspended user.
        actor: ctx.actorId ? { userId: ctx.actorId } : { userId },
        data: { userId },
      }),
      { aggregateType: 'User', aggregateId: userId },
    );
    return revoked.count;
  }
}

/** SHA-256 hex — the ONLY representation of a refresh token ever stored. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
