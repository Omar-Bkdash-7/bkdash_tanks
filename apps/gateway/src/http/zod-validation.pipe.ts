import {
  BadRequestException,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';
import type { ZodIssue, ZodType } from 'zod';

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
 * The catalogue code for one failing field (P0.2).
 *
 * The app must place a message under the right input and translate it, so
 * each issue carries a stable discriminator instead of only English text.
 * The names are the catalogue's, not Zod's: `invalid_format` is published as
 * `invalid_string` (the vocabulary the contract task names), and anything
 * unlisted falls back to `invalid_value` so a client never receives a code the
 * catalogue does not know.
 *
 * A MISSING key arrives from Zod as `invalid_type`; the app needs `required`
 * for that case, because an empty field and a wrong-typed field are different
 * messages. Zod 4 keeps neither the input nor a `received` field on the issue,
 * so the value is read from the parsed input at the issue's own path — that is
 * independent of the message text and of any locale.
 */
function valueAt(input: unknown, path: PropertyKey[]): unknown {
  let current = input;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current;
}

function issueCode(issue: ZodIssue, input: unknown): string {
  switch (issue.code) {
    case 'invalid_type':
      return valueAt(input, issue.path) === undefined ? 'required' : 'invalid_type';
    case 'too_big':
      return 'too_big';
    case 'too_small':
      return 'too_small';
    case 'invalid_format':
      return 'invalid_string';
    case 'not_multiple_of':
      return 'not_multiple_of';
    case 'unrecognized_keys':
      return 'unrecognized_keys';
    case 'invalid_union':
      return 'invalid_union';
    case 'invalid_value':
      return 'invalid_value';
    case 'custom':
      return 'custom';
    default:
      return 'invalid_value';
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
 * or custom), `message: 'Validation failed'` and one entry per failing field
 * in `details.issues`:
 *
 *   { path: 'lines.0.quantity', code: 'too_small', message: '…' }
 *
 * `path` is dotted (`lines.0.quantity`), and `code` is always a catalogued
 * per-field code.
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
          code: issueCode(issue, value),
          message: issue.message,
        })),
      });
    }
    return parsed.data;
  }
}
