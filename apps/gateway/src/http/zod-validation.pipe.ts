import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

/**
 * Schema validation of HTTP inputs (docs/tasks/m1.md M1.7) with the SAME
 * vocabulary as the rest of the repo: zod. A route declares its schema and
 * pipes the value through it —
 *
 *   @Post() create(@Body(new ZodValidationPipe(bodySchema)) body: Body) {}
 *
 * A failing value becomes 400 with the common error envelope: `code:
 * BAD_REQUEST`, `message: 'Validation failed'` and the per-field issues in
 * `details` (the AllExceptionsFilter carries the envelope out, rendering
 * every extra response key inside `details` — here `details.issues`).
 */
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodType) {}

  transform(value: unknown): unknown {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException({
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
