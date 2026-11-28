import { z } from 'zod';
import type { SchemaObject } from '@nestjs/swagger';

/**
 * A zod schema as an OpenAPI schema, for the `@ApiBody` of a route that
 * validates with the SAME schema. Without it the body is documented as a bare
 * `{ type: 'object' }` and the generated Dart client has no model to work
 * with (docs/tasks/m7.md M7.6).
 *
 * `io: 'input'` documents what the caller sends (before defaults and
 * transforms), which is what a request body is; `target: 'openapi-3.0'`
 * matches the document Swagger emits.
 */
export function zodBodySchema(schema: z.ZodType): SchemaObject {
  return z.toJSONSchema(schema, {
    io: 'input',
    target: 'openapi-3.0',
  }) as SchemaObject;
}
