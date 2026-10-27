import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { createLogger } from './logger.js';
import { runWithCorrelationId } from '../correlation.js';

interface LogFixture {
  logger: Logger;
  lines: () => Record<string, unknown>[];
  cleanup: () => void;
}

/**
 * A synchronous file destination is used instead of an in-memory stream:
 * pino flushes sync destinations synchronously, so log lines are on disk as
 * soon as the log call returns and assertions are deterministic.
 */
function fixture(): LogFixture {
  const dir = mkdtempSync(join(tmpdir(), 'bkdash-logs-'));
  const file = join(dir, 'app.log');
  const logger = createLogger({
    destination: pino.destination({ dest: file, sync: true, mkdir: true }),
  });
  const lines = () =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { logger, lines, cleanup };
}

describe('pino logging (redaction + correlationId)', () => {
  let fx: LogFixture;

  beforeEach(() => {
    fx = fixture();
  });

  afterEach(() => {
    fx?.cleanup();
  });

  it('redacts every sensitive field at the top level', () => {
    fx.logger.info({
      otp: '123456',
      authorization: 'Bearer x',
      token: 't',
      password: 'p',
      hash: 'h',
      secret: 's',
    });

    const entry = fx.lines()[0];
    expect(entry.otp).toBe('[REDACTED]');
    expect(entry.authorization).toBe('[REDACTED]');
    expect(entry.token).toBe('[REDACTED]');
    expect(entry.password).toBe('[REDACTED]');
    expect(entry.hash).toBe('[REDACTED]');
    expect(entry.secret).toBe('[REDACTED]');
  });

  it('redacts sensitive fields at arbitrary nesting depth (objects and arrays)', () => {
    fx.logger.info({
      headers: { authorization: 'Bearer x' },
      user: { otp: '123456' },
      nested: [{ password: 'p' }, { deep: { secret: 's' } }],
    });

    const entry = fx.lines()[0];
    expect(entry.headers).toEqual({ authorization: '[REDACTED]' });
    expect(entry.user).toEqual({ otp: '[REDACTED]' });
    expect(entry.nested).toEqual([
      { password: '[REDACTED]' },
      { deep: { secret: '[REDACTED]' } },
    ]);
  });

  it('keeps non-sensitive values intact', () => {
    fx.logger.info({ userId: 'u1', correlationId: 'keep-me', count: 2 });
    const entry = fx.lines()[0];
    expect(entry.userId).toBe('u1');
    expect(entry.count).toBe(2);
  });

  it('attaches correlationId from the surrounding AsyncLocalStorage scope', () => {
    runWithCorrelationId('corr-test-1', () => {
      fx.logger.info('with correlation');
    });
    expect(fx.lines()[0].correlationId).toBe('corr-test-1');
  });

  it('emits no correlationId outside of a correlation scope', () => {
    fx.logger.info('without correlation');
    expect(fx.lines()[0].correlationId).toBeUndefined();
  });

  it('keeps the message as a plain string field', () => {
    fx.logger.info('hello');
    expect(fx.lines()[0].msg).toBe('hello');
  });
});
