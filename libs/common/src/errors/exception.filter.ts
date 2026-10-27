import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import type { Logger as PinoLogger } from 'pino';
import { getCorrelationId, newCorrelationId } from '../correlation.js';

/**
 * Error envelope returned by the global exception filter
 * (docs/design/16-libs.md).
 */
export interface ErrorBody {
  code: string;
  message: string;
  details?: unknown;
  correlationId: string;
}

/**
 * Terminus readiness responses carry their own documented contract
 * (`{ status, info, error, details }`). They must flow through the filter
 * verbatim so Kubernetes probes and monitoring keep parsing them; the error
 * envelope is for domain errors only.
 */
export interface HealthCheckErrorBody {
  status: string;
  info: Record<string, unknown>;
  error: Record<string, unknown>;
  details: Record<string, unknown>;
}

export type HandledErrorBody = ErrorBody | HealthCheckErrorBody;

export function isHealthCheckPayload(response: unknown): response is HealthCheckErrorBody {
  if (response === null || typeof response !== 'object') return false;
  const record = response as Record<string, unknown>;
  return (
    typeof record.status === 'string' &&
    typeof record.info === 'object' &&
    record.info !== null &&
    typeof record.error === 'object' &&
    record.error !== null &&
    typeof record.details === 'object' &&
    record.details !== null
  );
}

const statusToCode: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_FAILED',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_ERROR',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
};

export function codeForStatus(status: number): string {
  return statusToCode[status] ?? `HTTP_${status}`;
}

/**
 * Pure mapping from a thrown value to its HTTP status and error envelope.
 * Unknown (non-HttpException) errors never leak internals.
 */
export function resolveErrorPayload(
  exception: unknown,
  correlationId: string = newCorrelationId(),
): { status: number; body: HandledErrorBody } {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const response = exception.getResponse();

    // Terminus health payloads pass through untouched.
    if (isHealthCheckPayload(response)) {
      return { status, body: response };
    }

    let message: string;
    let code: string | undefined;
    let details: unknown;

    if (typeof response === 'string') {
      message = response;
    } else if (response !== null && typeof response === 'object') {
      const record = response as Record<string, unknown>;
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key === 'message' || key === 'code' || key === 'statusCode' || key === 'error') {
          continue;
        }
        rest[key] = value;
      }
      details = Object.keys(rest).length > 0 ? rest : undefined;
      message =
        typeof record.message === 'string'
          ? record.message
          : Array.isArray(record.message)
            ? record.message.map(String).join('; ')
            : exception.message;
      code = typeof record.code === 'string' ? record.code : undefined;
    } else {
      message = exception.message;
    }

    return {
      status,
      body: {
        code: code ?? codeForStatus(status),
        message,
        details,
        correlationId,
      },
    };
  }

  return {
    status: 500,
    body: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      correlationId,
    },
  };
}

/**
 * Global exception filter returning `{ code, message, details, correlationId }`
 * for every unhandled error.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger?: PinoLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const correlationId = getCorrelationId() ?? newCorrelationId();
    const { status, body } = resolveErrorPayload(exception, correlationId);

    if (status >= 500 && this.logger) {
      this.logger.error(
        { err: exception, httpStatus: status, correlationId },
        'Unhandled request error',
      );
    }

    response.status(status).json(body);
  }
}
