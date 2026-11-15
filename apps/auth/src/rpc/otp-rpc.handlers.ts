import {
  newEventId,
  parseOtpRequestMessage,
  parseOtpSendCommand,
  parseOtpVerifyMessage,
  type AuthOtpRequestResponse,
  type AuthOtpVerifyResponse,
  type OtpSendCommand,
} from '@bkdash/contracts';
import type { Logger } from 'pino';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { Prisma } from '../generated/prisma/client.js';
import { normalizeEmail } from '../contact/normalize.js';
import type { OtpConfig } from '../config/otp.config.js';
import type { AuthRateLimitConfig } from '../config/rate-limit.config.js';
import type { OtpService } from '../otp/otp.service.js';
import { identityHash } from '../otp/otp.store.js';
import type { AuthRateLimitStore } from '../ratelimit/rate-limit.store.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { TokenService } from '../token/token.service.js';
import { resolveUserPermissions, type Role } from '../session/permissions.js';
import type { SessionService } from '../session/session.service.js';

/**
 * The publish side-channel of the ephemeral `notification.otp.send`
 * command: the runner owns the amqplib channel and hands the handlers this
 * closure, so the RPC layer never touches amqplib directly.
 */
export type OtpCommandPublisher = (
  command: OtpSendCommand,
  ttlMs: number,
) => Promise<void>;

export interface OtpRpcHandlersOptions {
  prisma: PrismaService;
  otp: OtpService;
  otpConfig: OtpConfig;
  tokens: TokenService;
  sessions: SessionService;
  publishOtp: OtpCommandPublisher;
  /**
   * M1.8: the per-EMAIL damper of the request flow (docs/tasks/m1.md:
   * "an extra limit per email ... inside auth"). Absent in bare boots —
   * the flow then runs unlimited (tests without Redis).
   */
  rateLimit?: AuthRateLimitStore;
  rateLimitConfig?: AuthRateLimitConfig;
  logger?: Logger;
}

/**
 * The handlers behind the `auth.otp.request` and `auth.otp.verify` queues
 * (docs/tasks/m1.md M1.4; docs/design/04-auth.md OTP rules 1-3, session
 * rules 4 and 6):
 *
 * - **anti-enumeration is about the response, not the side effects**: a
 *   missing (or suspended) account answers the same `{ ok: true }` as a
 *   successful send, but gets NO code, NO Redis record, NO email — issuing
 *   OTPs for dead inboxes would be an email-bombing vector. A resend
 *   cooldown also answers `{ ok: true }` (rule 3 verbatim), logged
 *   internally only.
 * - the code is delivered by publishing the ephemeral command with a TTL
 *   equal to the OTP lifetime; the code is never logged here either — the
 *   audit rows carry counters and outcomes only.
 * - the first successful verification activates PENDING → ACTIVE (rule 6),
 *   stamps `emailVerifiedAt` (first time only)/`lastLoginAt`, writes the
 *   OTP_VERIFIED and LOGIN audit rows in one transaction, and mints the
 *   access token with `sub`/`role`/`permissions`/`sid`.
 */
export class OtpRpcHandlers {
  private readonly prisma: PrismaService;
  private readonly otp: OtpService;
  private readonly otpConfig: OtpConfig;
  private readonly tokens: TokenService;
  private readonly sessions: SessionService;
  private readonly publishOtp: OtpCommandPublisher;
  private readonly rateLimit?: AuthRateLimitStore;
  private readonly rateLimitConfig?: AuthRateLimitConfig;
  private readonly logger?: Logger;

  constructor(options: OtpRpcHandlersOptions) {
    this.prisma = options.prisma;
    this.otp = options.otp;
    this.otpConfig = options.otpConfig;
    this.tokens = options.tokens;
    this.sessions = options.sessions;
    this.publishOtp = options.publishOtp;
    this.rateLimit = options.rateLimit;
    this.rateLimitConfig = options.rateLimitConfig;
    this.logger = options.logger;
  }

  /**
   * M1.8: the per-EMAIL limit BEFORE any lookup (docs/tasks/m1.md: the
   * limit is the damper, not the flow). A breach answers the SAME
   * `{ ok: true }` as a fresh send (rule 3 verbatim — the same UX as the
   * resend cooldown, zero enumeration surface) but issues NOTHING: no
   * code, no Redis record, no email, no audit row. Logged internally only.
   *
   * The store itself fails open (Redis outage → allowed) so the limiter
   * can never turn an outage into a login outage.
   */
  private async otpRequestLimited(email: string): Promise<boolean> {
    if (!this.rateLimit || !this.rateLimitConfig) {
      return false; // No store wired (bare boots): the flow runs unlimited.
    }
    const verdict = await this.rateLimit.hit(
      'otp-email',
      identityHash(email),
      this.rateLimitConfig.otpEmailLimit,
      this.rateLimitConfig.windowSeconds * 1000,
    );
    if (verdict.allowed) {
      return false;
    }
    this.logger?.info(
      {
        rpc: 'auth.otp.request',
        outcome: 'rate_limited',
        totalHits: verdict.totalHits,
        retryAfterMs: verdict.retryAfterMs,
      },
      'auth.otp.request.handled',
    );
    return true;
  }

  /**
   * `auth.otp.request`: issues a login code for an existing, non-suspended
   * account and publishes the ephemeral command; every other path answers
   * the same `{ ok: true }`.
   */
  async handleRequest(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthOtpRequestResponse> {
    const message = parseOtpRequestMessage(raw);
    const email = normalizeEmail(message.email);

    // M1.8: the damper BEFORE the user lookup — the cheapest rejection
    // possible (no database round-trip for a flood).
    if (await this.otpRequestLimited(email)) {
      return { ok: true };
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, status: true, locale: true },
    });

    // Rule 3: the response shape is fixed. The side effects are not: no
    // user → nothing at all (a code for a dead inbox is an attack vector);
    // suspended → no login path either.
    if (!user || user.status === 'SUSPENDED') {
      this.logger?.info(
        {
          rpc: 'auth.otp.request',
          outcome: user ? 'suspended' : 'unknown_account',
        },
        'auth.otp.request.handled',
      );
      return { ok: true };
    }

    const issued = await this.otp.issue('login', email);

    if (issued.status === 'cooldown') {
      // Same response as a fresh send — the cooldown must not leak either.
      this.logger?.debug(
        {
          rpc: 'auth.otp.request',
          outcome: 'cooldown',
          retryAfterMs: issued.retryAfterMs,
        },
        'auth.otp.request.handled',
      );
      return { ok: true };
    }

    const ttlMs = this.otpConfig.codeTtlSeconds * 1000;
    const command = parseOtpSendCommand({
      code: issued.code,
      toAddress: email,
      locale: user.locale,
      ttlSeconds: this.otpConfig.codeTtlSeconds,
      correlationId: newEventId(),
    });
    await this.publishOtp(command, ttlMs);

    await this.prisma.authEvent.create({
      data: {
        userId: user.id,
        email,
        type: 'OTP_REQUESTED',
        ip: message.ip ?? null,
        userAgent: message.userAgent ?? null,
        // Counters and trace ids only — never the code
        // (docs/design/04-auth.md).
        metadata: {
          ttlSeconds: this.otpConfig.codeTtlSeconds,
          ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
        },
      },
    });

    this.logger?.info(
      { rpc: 'auth.otp.request', outcome: 'issued', ttlMs },
      'auth.otp.request.handled',
    );
    return { ok: true };
  }

  /**
   * `auth.otp.verify`: claims the code atomically; on success activates
   * PENDING → ACTIVE, audits, and mints the access token.
   */
  async handleVerify(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthOtpVerifyResponse> {
    const message = parseOtpVerifyMessage(raw);
    const email = normalizeEmail(message.email);

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, status: true, role: true, emailVerifiedAt: true },
    });
    if (!user) {
      // No OTP exists for a missing account — say so, without an audit row
      // (nothing to audit for an address that was never invited).
      return { ok: false, reason: 'not_found' };
    }

    const verdict = await this.otp.verify('login', email, message.code);

    switch (verdict.status) {
      case 'invalid': {
        await this.audit('OTP_FAILED', user.id, email, message, {
          attemptsLeft: verdict.attemptsLeft,
        }, ctx.correlationId);
        this.logger?.info(
          {
            rpc: 'auth.otp.verify',
            outcome: 'invalid',
            attemptsLeft: verdict.attemptsLeft,
          },
          'auth.otp.verify.handled',
        );
        return { ok: false, reason: 'invalid', attemptsLeft: verdict.attemptsLeft };
      }
      case 'locked': {
        await this.audit('OTP_LOCKED', user.id, email, message, {}, ctx.correlationId);
        this.logger?.warn(
          { rpc: 'auth.otp.verify', outcome: 'locked' },
          'auth.otp.verify.handled',
        );
        return { ok: false, reason: 'locked' };
      }
      case 'not_found': {
        this.logger?.debug(
          { rpc: 'auth.otp.verify', outcome: 'not_found' },
          'auth.otp.verify.handled',
        );
        return { ok: false, reason: 'not_found' };
      }
      case 'ok': {
        return this.grantSession(user.id, user.role, user.emailVerifiedAt, email, message, ctx);
      }
    }
  }

  /**
   * The success path of one verification: activate the account, stamp the
   * login, write the audit rows AND open the session (the first refresh
   * token) in one transaction, then resolve the permission set and mint
   * both tokens.
   */
  private async grantSession(
    userId: string,
    role: Role,
    verifiedAt: Date | null,
    email: string,
    message: { ip?: string; userAgent?: string },
    ctx: RpcHandlerContext = {},
  ): Promise<AuthOtpVerifyResponse> {
    const now = new Date();
    // The session id of this login (uuid v7, time-ordered). The refresh
    // family binds to it; M1.8 revokes it via auth.session.revoked.
    const sid = newEventId();

    // ONE transaction: activation + audit + the session's first refresh
    // row commit atomically (M1.5).
    const { refreshToken } = await this.prisma.$transaction(async (tx) => {
      // PENDING → ACTIVE on the first successful verification (rule 6);
      // ACTIVE stays ACTIVE. emailVerifiedAt is written once — the first
      // verification is the proof of the address.
      await tx.user.update({
        where: { id: userId },
        data: {
          status: 'ACTIVE',
          ...(verifiedAt ? {} : { emailVerifiedAt: now }),
          lastLoginAt: now,
        },
      });
      await tx.authEvent.create({
        data: {
          userId,
          email,
          type: 'OTP_VERIFIED',
          ip: message.ip ?? null,
          userAgent: message.userAgent ?? null,
          metadata: {},
        },
      });
      await tx.authEvent.create({
        data: {
          userId,
          email,
          type: 'LOGIN',
          ip: message.ip ?? null,
          userAgent: message.userAgent ?? null,
          metadata: {
            sid,
            ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
          },
        },
      });
      return this.sessions.startSession(tx, {
        userId,
        sid,
        ip: message.ip,
        userAgent: message.userAgent,
      });
    });

    // Fresh reads + signing outside the transaction (CPU-bound crypto and
    // reads never hold row locks).
    const permissions = await resolveUserPermissions(this.prisma, userId, role);
    const issued = await this.tokens.sign({
      sub: userId,
      role,
      permissions,
      sid,
    });

    this.logger?.info(
      {
        rpc: 'auth.otp.verify',
        outcome: 'ok',
        role,
        permissionCount: permissions.length,
      },
      'auth.otp.verify.handled',
    );
    return {
      ok: true,
      accessToken: issued.accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresInSeconds: issued.expiresInSeconds,
    };
  }

  private async audit(
    type: 'OTP_FAILED' | 'OTP_LOCKED',
    userId: string,
    email: string,
    message: { ip?: string; userAgent?: string },
    metadata: Record<string, unknown>,
    correlationId?: string,
  ): Promise<void> {
    await this.prisma.authEvent.create({
      data: {
        userId,
        email,
        type,
        ip: message.ip ?? null,
        userAgent: message.userAgent ?? null,
        metadata: {
          ...metadata,
          ...(correlationId ? { correlationId } : {}),
        } as Prisma.InputJsonValue,
      },
    });
  }
}
