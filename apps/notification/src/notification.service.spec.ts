import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';
import { NotificationService } from './notification.service.js';
import type { PrismaService } from './prisma/prisma.service.js';
import { Mailer } from './mail/mailer.js';

interface RowState {
  id: string;
  template: string;
  locale: string;
  toAddress: string;
  params: unknown;
  status: string;
  attempts: number;
  lastError: string | null;
  providerMessageId: string | null;
  sentAt: Date | null;
  sourceEventId: string | null;
  correlationId: string | null;
}

interface RowRef {
  id: string;
  status: string;
}

/** In-memory stand-in for the notifications delegate of PrismaService. */
function makeDb(rows: Map<string, RowState>): PrismaService {
  let nextId = 1;
  const db = {
    notification: {
      async findFirst(args: {
        where: {
          template: string;
          toAddress: string;
          sourceEventId: string | null;
        };
      }): Promise<RowRef | null> {
        const { where } = args;
        for (const row of rows.values()) {
          if (
            row.template === where.template &&
            row.toAddress === where.toAddress &&
            row.sourceEventId === where.sourceEventId
          ) {
            return { id: row.id, status: row.status };
          }
        }
        return null;
      },
      async create(args: {
        data: Partial<
          Pick<
            RowState,
            | 'template'
            | 'locale'
            | 'toAddress'
            | 'params'
            | 'status'
            | 'attempts'
            | 'sourceEventId'
            | 'correlationId'
          >
        >;
      }): Promise<{ id: string; attempts: number }> {
        const d = args.data;
        const row: RowState = {
          id: `row-${nextId++}`,
          template: d.template ?? '',
          locale: d.locale ?? 'ar',
          toAddress: d.toAddress ?? '',
          params: d.params,
          status: d.status ?? 'QUEUED',
          attempts: d.attempts ?? 0,
          lastError: null,
          providerMessageId: null,
          sentAt: null,
          sourceEventId: d.sourceEventId ?? null,
          correlationId: d.correlationId ?? null,
        };
        rows.set(row.id, row);
        return { id: row.id, attempts: row.attempts };
      },
      async update(args: {
        where: { id: string };
        data: {
          attempts?: { increment: number };
          status?: string;
          lastError?: string | null;
          providerMessageId?: string | null;
          sentAt?: Date | null;
        };
      }): Promise<{ id: string; attempts: number }> {
        const row = rows.get(args.where.id);
        if (!row) throw new Error('row not found');
        const d = args.data;
        if (d.attempts?.increment) row.attempts += d.attempts.increment;
        if (d.status !== undefined) row.status = d.status;
        if (d.lastError !== undefined) row.lastError = d.lastError;
        if (d.providerMessageId !== undefined) {
          row.providerMessageId = d.providerMessageId;
        }
        if (d.sentAt !== undefined) row.sentAt = d.sentAt;
        return { id: row.id, attempts: row.attempts };
      },
    },
  };
  return db as unknown as PrismaService;
}

function makeMailer(overrides: { send?: Mailer['send'] } = {}): Mailer {
  const mailer = new Mailer({ host: 'smtp.test', port: 2525, from: 'x@y.z' });
  const send = vi.spyOn(mailer, 'send');
  if (overrides.send) {
    send.mockImplementation(overrides.send);
  } else {
    send.mockResolvedValue({
      providerMessageId: '<msg-1@mailpit.local>',
      accepted: ['user@example.com'],
    });
  }
  return mailer;
}

function makeLogger(): Logger & {
  lines: Array<{ obj: object; msg: string }>;
} {
  const lines: Array<{ obj: object; msg: string }> = [];
  const push =
    (level: string) =>
    (obj: object, msg?: string): unknown => {
      lines.push({ obj, msg: msg ?? level });
      return obj;
    };
  return {
    lines,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  } as unknown as Logger & { lines: Array<{ obj: object; msg: string }> };
}

const command = {
  code: '483920',
  toAddress: 'user@example.com',
  locale: 'ar' as const,
  ttlSeconds: 300,
  correlationId: '018f3a2b-7c1d-7cc2-9d3e-4f5a6b7c8d90',
  sourceEventId: undefined,
};

describe('NotificationService', () => {
  let rows: Map<string, RowState>;
  let db: PrismaService;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    rows = new Map();
    db = makeDb(rows);
    logger = makeLogger();
  });

  it('records a QUEUED row with code-free params, then marks it SENT', async () => {
    const service = new NotificationService(db, makeMailer(), logger);
    await service.deliverOtpLogin(command);

    expect(rows.size).toBe(1);
    const row = [...rows.values()][0];
    expect(row.status).toBe('SENT');
    expect(row.template).toBe('OTP_LOGIN');
    expect(row.locale).toBe('ar');
    expect(row.params).toEqual({ ttlMinutes: 5 });
    expect(row.attempts).toBe(1);
    expect(row.providerMessageId).toBe('<msg-1@mailpit.local>');
    expect(row.sentAt).toBeInstanceOf(Date);
    expect(row.lastError).toBeNull();
    // The code never lands in the persisted params.
    expect(JSON.stringify(row.params)).not.toContain('483920');
  });

  it('hands the code to the renderer but never stores or logs it', async () => {
    const mailer = makeMailer();
    const send = vi.mocked(mailer.send);
    const service = new NotificationService(db, mailer, logger);
    await service.deliverOtpLogin(command);

    const email = send.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      html: string;
      text: string;
    };
    expect(email.to).toBe('user@example.com');
    expect(email.html).toContain('483920'); // the email body shows it
    expect(email.subject).toBe('رمز الدخول الخاص بك');

    // But the ledger and the logs do not.
    for (const row of rows.values()) {
      expect(JSON.stringify(row)).not.toContain('483920');
    }
    for (const line of logger.lines) {
      expect(JSON.stringify(line)).not.toContain('483920');
      expect(JSON.stringify(line)).not.toContain('user@example.com');
    }
  });

  it('raises attempts on an SMTP failure and marks the row FAILED', async () => {
    const mailer = makeMailer({
      send: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:1025');
      },
    });
    const service = new NotificationService(db, mailer, logger);

    await expect(service.deliverOtpLogin(command)).rejects.toThrow(
      /ECONNREFUSED/,
    );

    const row = [...rows.values()][0];
    expect(row.status).toBe('FAILED');
    expect(row.attempts).toBe(1);
    expect(row.lastError).toContain('ECONNREFUSED');
    expect(logger.lines.some((l) => l.msg === 'notification.failed')).toBe(
      true,
    );
  });

  it('a redelivery of the same source raises attempts and retries the send', async () => {
    let calls = 0;
    const mailer = makeMailer({
      send: async () => {
        calls++;
        if (calls === 1) throw new Error('SMTP dead');
        return {
          providerMessageId: '<msg-2@mailpit.local>',
          accepted: ['user@example.com'],
        };
      },
    });
    const service = new NotificationService(db, mailer, logger);
    const withSource = {
      ...command,
      sourceEventId: '018f3a2b-0000-7cc2-9d3e-000000000002',
    };

    await expect(service.deliverOtpLogin(withSource)).rejects.toThrow(
      'SMTP dead',
    );
    await expect(service.deliverOtpLogin(withSource)).resolves.toBeUndefined();

    const row = [...rows.values()][0];
    expect(rows.size).toBe(1); // same row adopted, not duplicated
    expect(row.attempts).toBe(2);
    expect(row.status).toBe('SENT');
    expect(row.providerMessageId).toBe('<msg-2@mailpit.local>');
    expect(row.lastError).toBeNull();
  });

  it('skips a redelivery of an already-SENT notification (idempotency)', async () => {
    const service = new NotificationService(db, makeMailer(), logger);
    const withSource = {
      ...command,
      sourceEventId: '018f3a2b-0000-7cc2-9d3e-000000000001',
    };

    await service.deliverOtpLogin(withSource);
    await service.deliverOtpLogin(withSource);

    const row = [...rows.values()][0];
    expect(rows.size).toBe(1);
    expect(row.attempts).toBe(1); // no second attempt was made
    expect(
      logger.lines.some((l) => l.msg === 'notification.duplicate_skipped'),
    ).toBe(true);
  });

  it('rows without a sourceEventId are never deduplicated (distinct NULLs)', async () => {
    const service = new NotificationService(db, makeMailer(), logger);
    await service.deliverOtpLogin(command);
    await service.deliverOtpLogin(command);

    expect(rows.size).toBe(2);
  });

  it('refuses params that carry the code — the design tripwire', async () => {
    const service = new NotificationService(db, makeMailer(), logger);

    await expect(
      service.deliver({
        template: 'OTP_LOGIN',
        locale: 'en',
        toAddress: 'user@example.com',
        params: { code: '483920', ttlMinutes: 5 },
      }),
    ).rejects.toThrow(/must never contain the OTP code/);
    expect(rows.size).toBe(0);
  });

  it('rejects an unknown template name', async () => {
    const service = new NotificationService(db, makeMailer(), logger);

    await expect(
      service.deliver({
        template: 'LOW_STOCK' as 'OTP_LOGIN',
        locale: 'en',
        toAddress: 'user@example.com',
        params: {},
      }),
    ).rejects.toThrow(RangeError);
  });
});
