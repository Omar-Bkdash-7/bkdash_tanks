import {
  BadRequestException,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';
import type { ZodType } from 'zod';

/**
 * The error `code` for a failing input, by where the value came from. The
 * catalog (libs/common `errors/error-catalog.ts`) documents each one at 400:
 * the request was malformed, so it is not the 422 reserved for a well-formed
 * request a business rule refuses.
 */
function validationCode(type: ArgumentMetadata['type'] | undefined): string {
  switch (type) {
    case 'query':
      return 'query_validation';
    case 'param':
      return 'path_validation';
    case 'body':
      return 'body_validation';
    case 'custom':
      return 'header_validation';
    default:
      return 'body_validation';
  }
}

/**
 * Schema validation of HTTP inputs (docs/tasks/m1.md M1.7) with the SAME
 * vocabulary as the rest of the repo: zod. A route declares its schema and
 * pipes the value through it —
 *
 *   @Post() create(@Body(new ZodValidationPipe(bodySchema)) body: Body) {}
 *
 * A failing value becomes 400 with the common error envelope: `code:
 * <source>_validation` (from Nest's argument metadata — body, query, param
 * or custom), `message: 'Validation failed'` and the per-field issues in
 * `details.issues` (the AllExceptionsFilter carries the envelope out).
 */
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodType) {}

  transform(value: unknown, metadata?: ArgumentMetadata): unknown {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException({
        code: validationCode(metadata?.type),
        message: 'Validation failed',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String).join('.'),
          message: issue.message,
        })),
      });
    }
    return parsed.data;
  }
}