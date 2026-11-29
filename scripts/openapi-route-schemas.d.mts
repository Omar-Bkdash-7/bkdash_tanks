/** Types for `openapi-route-schemas.mjs` (imported by the generator spec). */

/** The keys of the object a handler returns; null when it passes the reply through. */
export interface ReturnedShape {
  readonly keys: string[];
  readonly spread: boolean;
}

export interface RouteSchemaRow {
  readonly file: string;
  readonly operationId: string;
  readonly schema?: string;
  /** The body's contract schema; `!name` = an expression that was not resolved. */
  readonly body?: string;
  readonly returned?: ReturnedShape | null;
  readonly reason?: string;
}

/** operationId (`ClassName_method`) → schemas and the returned shape. */
export function collectRouteSchemas(
  sourceDir: string,
): Map<string, { schema?: string; returned: ReturnedShape | null; body?: string }>;

/** The security metadata of one route, from its decorators. */
export interface RouteMeta {
  readonly public: boolean;
  readonly permissions: string[];
  readonly roles: string[];
}

/**
 * operationId (`ClassName_method`) → what the guards enforce, for every route
 * (including the ones without a derivable model).
 */
export function collectRouteMeta(sourceDir: string): Map<string, RouteMeta>;

/** Every route with its mapping, or the reason it was skipped. */
export function reportRouteSchemas(sourceDir: string): RouteSchemaRow[];
