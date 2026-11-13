import {
  AUTH_USER_REGISTERED_EVENT,
  makeEventEnvelope,
  newEventId,
  parseRegisterMessage,
  type AuthRegisterResponse,
} from '@bkdash/contracts';
import { OutboxService } from '@bkdash/outbox';
import type { RpcHandlerContext } from '@bkdash/messaging';
import type { Logger } from 'pino';
import { normalizeEmail, normalizePhone } from '../contact/normalize.js';
import type { Prisma } from '../generated/prisma/client.js';

/** Structural surface the registration handler needs (tx or client). */
type DbClient = Pick<Prisma.TransactionClient, 'user' | 'authEvent'> & {
  /** The interactive-transaction form (the outer client provides it). */
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<R>;
};

export interface RegisterRpcHandlersOptions {
  prisma: DbClient;
  outbox: OutboxService;
  logger?: Logger;
}

/**
 * The handler behind the `auth.register` queue (docs/tasks/m1.md M1.5;
 * docs/design/04-auth.md rule 6): self-registration creates a **CUSTOMER in
 * PENDING** — activated by the first successful OTP verification (M1.4's
 * grant path) — and publishes `auth.user.registered.v1` **through the
 * transactional outbox**, atomic with the insert.
 *
 * A duplicate email or phone is a TYPED failure
 * (`duplicate_email` / `duplicate_phone`), the M1.5 verify item's "clear
 * error" — not a transport-level `{ error }` blob the caller cannot render
 * field-level. The unique constraints back the pre-check up: a lost race
 * against a concurrent registration maps the P2002 to the same reasons.
 */
export class RegisterRpcHandlers {
  private readonly prisma: DbClient;
  private readonly outbox: OutboxService;
  private readonly logger?: Logger;

  constructor(options: RegisterRpcHandlersOptions) {
    this.prisma = options.prisma;
    this.outbox = options.outbox;
    this.logger = options.logger;
  }

  async handleRegister(
    raw: unknown,
    ctx: RpcHandlerContext = {},
  ): Promise<AuthRegisterResponse> {
    const message = parseRegisterMessage(raw);
    const email = normalizeEmail(message.email);
    const phone = normalizePhone(message.phone);

    // Typed duplicate answers without exceptions (the happy path of the
    // verify item). The DB unique constraints remain the last word.
    const byEmail = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (byEmail !== null) {
      this.logger?.info(
        { rpc: 'auth.register', outcome: 'duplicate_email' },
        'auth.register.handled',
      );
      return { ok: false, reason: 'duplicate_email' };
    }
    const byPhone = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (byPhone !== null) {
      this.logger?.info(
        { rpc: 'auth.register', outcome: 'duplicate_phone' },
        'auth.register.handled',
      );
      return { ok: false, reason: 'duplicate_phone' };
    }

    const userId = newEventId();
    const now = new Date();
    try {
      // ONE transaction: the user row, the audit row and the outbox row the
      // consumers (sales, notification) will react to — all commit together
      // or none of them does (the one-transaction rule of 13-flows.md).
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.user.create({
          data: {
            id: userId,
            email,
            phone,
            fullName: message.fullName,
            role: 'CUSTOMER',
            status: 'PENDING',
            ...(message.locale ? { locale: message.locale } : {}),
          },
        });
        await tx.authEvent.create({
          data: {
            userId,
            email,
            type: 'USER_REGISTERED',
            ip: message.ip ?? null,
            userAgent: message.userAgent ?? null,
            metadata: {},
          },
        });
        await this.outbox.add(
          tx,
          makeEventEnvelope({
            type: AUTH_USER_REGISTERED_EVENT,
            version: 1,
            producer: 'auth',
            occurredAt: now.toISOString(),
            // The RPC request's correlation id continues into the event.
            correlationId: ctx.correlationId ?? newEventId(),
            // Self-registration: the user acts as themselves.
            actor: { userId },
            data: { userId, email, phone, fullName: message.fullName },
          }),
          { aggregateType: 'User', aggregateId: userId },
        );
      });
    } catch (error) {
      const reasons = uniqueViolationFields(error);
      if (reasons !== null) {
        const reason = reasons.includes('email')
          ? 'duplicate_email'
          : 'duplicate_phone';
        this.logger?.info(
          { rpc: 'auth.register', outcome: reason, raced: true },
          'auth.register.handled',
        );
        return { ok: false, reason };
      }
      throw error;
    }

    this.logger?.info(
      { rpc: 'auth.register', outcome: 'registered' },
      'auth.register.handled',
    );
    return { ok: true, userId };
  }
}

/** Maps a Prisma unique-violation (P2002) to the violated field names. */
function uniqueViolationFields(error: unknown): string[] | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  ) {
    const target = (error as { meta?: { target?: unknown } }).meta?.target;
    if (Array.isArray(target)) {
      return target.filter((entry): entry is string => typeof entry === 'string');
    }
    return [];
  }
  return null;
}
