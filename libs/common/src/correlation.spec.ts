import {
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { CorrelationIdMiddleware } from './correlation.middleware.js';
import {
  getCorrelationId,
  newCorrelationId,
  runWithCorrelationId,
} from './correlation.js';
import {
  AllExceptionsFilter,
  ErrorBody,
  isHealthCheckPayload,
  resolveErrorPayload,
} from './errors/exception.filter.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fakeResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let body: unknown;
  return {
    statusCode: () => statusCode,
    body: () => body,
    setHeader: vi.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    }),
    header: vi.fn(),
    status: vi.fn((code: number) => {
      statusCode = code;
      return {
        json: vi.fn((payload: unknown) => {
          body = payload;
        }),
      };
    }),
  };
}

describe('correlation helpers', () => {
  it('generates UUID correlation ids', () => {
    expect(newCorrelationId()).toMatch(UUID_RE);
  });

  it('carries correlationId through an AsyncLocalStorage scope', () => {
    runWithCorrelationId('corr-1', () => {
      expect(getCorrelationId()).toBe('corr-1');
    });
    expect(getCorrelationId()).toBeUndefined();
  });

  it('scopes are nested safely', () => {
    runWithCorrelationId('outer', () => {
      runWithCorrelationId('inner', () => {
        expect(getCorrelationId()).toBe('inner');
      });
      expect(getCorrelationId()).toBe('outer');
    });
  });
});

describe('CorrelationIdMiddleware', () => {
  const middleware = new CorrelationIdMiddleware();

  it('reuses a well-formed incoming id and mirrors it in the response', () => {
    const res = fakeResponse();
    let seen: string | undefined;
    const next = vi.fn(() => {
      seen = getCorrelationId();
    });

    middleware.use(
      { headers: { 'x-correlation-id': 'client-abc-123' } } as never,
      res as never,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(seen).toBe('client-abc-123');
    expect(res.setHeader).toHaveBeenCalledWith('x-correlation-id', 'client-abc-123');
    expect(getCorrelationId()).toBeUndefined();
  });

  it('generates a fresh id when the header is missing', () => {
    const res = fakeResponse();
    let seen: string | undefined;
    middleware.use({ headers: {} } as never, res as never, () => {
      seen = getCorrelationId();
    });
    expect(seen).toMatch(UUID_RE);
    expect(res.setHeader).toHaveBeenCalledWith('x-correlation-id', seen);
  });

  it('generates a fresh id for hostile header values', () => {
    const res = fakeResponse();
    let seen: string | undefined;
    middleware.use(
      { headers: { 'x-correlation-id': 'bad id\nwith CRLF\u0000' } } as never,
      res as never,
      () => {
        seen = getCorrelationId();
      },
    );
    expect(seen).toMatch(UUID_RE);
  });

  it('uses the first value of an array header', () => {
    const res = fakeResponse();
    let seen: string | undefined;
    middleware.use(
      { headers: { 'x-correlation-id': ['a', 'b'] } } as never,
      res as never,
      () => {
        seen = getCorrelationId();
      },
    );
    expect(seen).toBe('a');
  });
});

describe('resolveErrorPayload', () => {
  /**
   * Envelope-path helper: every case below goes through the domain envelope,
   * while the Terminus passthrough branch asserts the union type separately.
   */
  function errorPayload(
    exception: unknown,
    correlationId: string,
  ): { status: number; body: ErrorBody } {
    const { status, body } = resolveErrorPayload(exception, correlationId);
    if (isHealthCheckPayload(body)) {
      throw new Error('unexpected health-check payload');
    }
    return { status, body };
  }

  it('maps an HttpException envelope with its own code', () => {
    const { status, body } = errorPayload(
      new UnprocessableEntityException({ code: 'MISMATCH', message: 'bad offer' }),
      'corr-1',
    );
    expect(status).toBe(422);
    expect(body.code).toBe('MISMATCH');
    expect(body.message).toBe('bad offer');
    expect(body.correlationId).toBe('corr-1');
    expect(body.details).toBeUndefined();
  });

  it('maps string HttpException bodies with a status-derived code', () => {
    const { status, body } = errorPayload(
      new NotFoundException('account not found'),
      'corr-2',
    );
    expect(status).toBe(404);
    expect(body.code).toBe('NOT_FOUND');
    expect(body.message).toBe('account not found');
  });

  it('joins ValidationPipe-style message arrays', () => {
    const { status, body } = errorPayload(
      new HttpException(
        {
          statusCode: 400,
          message: ['field a must be a string', 'field b must be positive'],
          error: 'Bad Request',
        },
        400,
      ),
      'corr-3',
    );
    expect(status).toBe(400);
    expect(body.code).toBe('BAD_REQUEST');
    expect(body.message).toBe(
      'field a must be a string; field b must be positive',
    );
  });

  it('hides internals for unknown errors', () => {
    const { status, body } = errorPayload(
      new Error('DB password hunter2 leaked'),
      'corr-4',
    );
    expect(status).toBe(500);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.message).toBe('Internal server error');
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('falls back to a synthetic correlation id when none is in scope', () => {
    const { body } = errorPayload(new Error('boom'), undefined as never);
    expect(body.correlationId).toMatch(UUID_RE);
  });

  it('lets Terminus health payloads through verbatim', () => {
    const payload = {
      status: 'error',
      info: {},
      error: { postgres: { status: 'down' } },
      details: { postgres: { status: 'down' } },
    };
    const resolved = resolveErrorPayload(
      new ServiceUnavailableException(payload),
      'corr-5',
    );
    expect(isHealthCheckPayload(resolved.body)).toBe(true);
    expect(resolved.status).toBe(503);
    expect(resolved.body).toEqual(payload as never);
  });
});

describe('AllExceptionsFilter', () => {
  it('writes the error envelope and keeps the correlation scope id', () => {
    const res = fakeResponse();
    const filter = new AllExceptionsFilter();
    runWithCorrelationId('corr-filter', () => {
      filter.catch(new NotFoundException('nope'), {
        switchToHttp: () => ({ getResponse: () => res }),
      } as never);
    });

    const body = res.body() as Record<string, unknown>;
    expect(res.statusCode()).toBe(404);
    expect(body).toEqual({
      code: 'NOT_FOUND',
      message: 'nope',
      details: undefined,
      correlationId: 'corr-filter',
    });
  });

  it('logs 5xx through the provided logger', () => {
    const res = fakeResponse();
    const errorLog = vi.fn();
    const filter = new AllExceptionsFilter({
      error: errorLog,
    } as never);
    filter.catch(new Error('boom'), {
      switchToHttp: () => ({ getResponse: () => res }),
    } as never);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(res.statusCode()).toBe(500);
  });
});
