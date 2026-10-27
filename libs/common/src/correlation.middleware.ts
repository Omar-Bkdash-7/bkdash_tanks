import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  CORRELATION_ID_HEADER,
  isAcceptableCorrelationId,
  newCorrelationId,
  runWithCorrelationId,
} from './correlation.js';

/**
 * Reads an incoming correlation id (or generates one) and opens an
 * AsyncLocalStorage scope so every log line and the exception filter on this
 * request can report the same correlationId. The id is mirrored back to the
 * caller in the response header.
 */
@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const header = req.headers?.[CORRELATION_ID_HEADER];
    const incoming = Array.isArray(header) ? header[0] : header;
    const correlationId = isAcceptableCorrelationId(incoming)
      ? incoming
      : newCorrelationId();
    res.setHeader(CORRELATION_ID_HEADER, correlationId);
    runWithCorrelationId(correlationId, next);
  }
}
