import * as contracts from '@bkdash/contracts';
import { z } from 'zod';
import type { SchemaObject } from '@nestjs/swagger';
import { componentNameOf } from './component-names.js';

/**
 * A zod schema as an OpenAPI schema, for the `@ApiBody` of a route that
 * validates with the SAME schema. Without it the body is documented as a bare
 * `{ type: 'object' }` and the generated Dart client has no model to work
 * with (docs/tasks/m7.md M7.6).
 *
 * `io: 'input'` documents what the caller sends (before defaults and
 * transforms), which is what a request body is; `target: 'openapi-3.0'`
 * matches the document Swagger emits.
 *
 * A schema exported by `@bkdash/contracts` is NAMED (P0.1): it is registered
 * once in `components.schemas` under its export name and every route that uses
 * it emits a `$ref`. The alternative — an inline copy per route — gives the
 * generated client one anonymous class per endpoint for the same shape, and
 * the same snapshot duplicated per route.
 */

/** The component name of a schema exported by `@bkdash/contracts`. */
const NAME_OF = new Map<z.ZodType, string>();

/** The JSON schemas to merge into `components.schemas`, by component name. */
const NAMED = new Map<string, SchemaObject>();


function isZod(value: unknown): value is z.ZodType {
  return typeof value === 'object' && value !== null && '_zod' in value;
}

for (const [exportName, value] of Object.entries(contracts)) {
  if (exportName.endsWith('Schema') && isZod(value)) {
    NAME_OF.set(value, componentNameOf(exportName));
  }
}

/** Registers the JSON of [name] once; a second conversion is the same shape. */
export function registerSchema(next: z.ZodType): SchemaObject {
  const name = NAME_OF.get(next);
  const json = z.toJSONSchema(next, {
    io: 'input',
    target: 'openapi-3.0',
  }) as SchemaObject;
  if (name === undefined || NAMED.has(name)) return json;
  NAMED.set(name, json);
  return { $ref: `#/components/schemas/${name}` } as SchemaObject;
}

/** The named schemas every route referenced, for `applyContractConventions`. */
export function namedSchemas(): ReadonlyMap<string, SchemaObject> {
  return NAMED;
}

/** A schema this module refused to name (it is not a contracts export). */
export function isNamed(schema: z.ZodType): boolean {
  return NAME_OF.has(schema);
}

export function zodBodySchema(schema: z.ZodType): SchemaObject {
  return registerSchema(schema);
}

export function zodOutputSchema(schema: z.ZodType): SchemaObject {
  const name = NAME_OF.get(schema);
  const json = z.toJSONSchema(schema, {
    io: 'output',
    target: 'openapi-3.0',
  }) as SchemaObject;
  if (name === undefined) return json;
  const key = `${name}Output`;
  if (!NAMED.has(key)) NAMED.set(key, json);
  return { $ref: `#/components/schemas/${key}` } as SchemaObject;
}
