/**
 * Regenerates the frozen /v1 contract (docs/tasks/m7.md M7.6).
 *
 * Node cannot import the Nest app directly (the sources are TypeScript with
 * `.js` specifiers), so the generator is a spec Vitest runs: it boots the
 * gateway with in-process stores (no Redis, no broker), builds the document
 * through the SAME function `/docs` uses, and writes it to OPENAPI_OUT.
 *
 * Skipped unless OPENAPI_OUT is set, so a normal `npm run test:e2e` run does
 * not rewrite the contract.
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as contracts from '@bkdash/contracts';
import { createLogger, type AppConfig } from '@bkdash/common';
import { collectRouteMeta, collectRouteSchemas } from '../../../scripts/openapi-route-schemas.mjs';
import { AppModule } from '../src/app.module.js';
import { loadGatewayAuthConfig } from '../src/auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from '../src/gateway-runtime.config.js';
import {
  buildOpenApiDocument,
  configureGatewayApp,
  hoistInlineSchemas,
} from '../src/gateway.setup.js';
import { componentNameOf } from '../src/http/component-names.js';
import { InMemoryRevocationStore } from '../src/revocation/revocation.store.js';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject, OperationObject } from '@nestjs/swagger';

const OUTPUT = process.env['OPENAPI_OUT'];
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The HTTP body a gateway route answers is the validated service reply MINUS
 * its `ok` discriminator (every controller strips it). This turns the RPC
 * success schema into the response schema: pick the `ok: true` branch of a
 * union, then drop `ok` from `properties`/`required`.
 *
 * Returns undefined for a shape it cannot reduce safely — a missing model is
 * better than a wrong one for the generated client.
 */
function successShape(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  const branches = Array.isArray(schema['anyOf'])
    ? (schema['anyOf'] as Record<string, unknown>[])
    : Array.isArray(schema['oneOf'])
      ? (schema['oneOf'] as Record<string, unknown>[])
      : undefined;

  /** zod emits `const: true` or `enum: [true]` depending on the literal. */
  const isOkTrue = (node: Record<string, unknown> | undefined): boolean =>
    node?.['const'] === true ||
    (Array.isArray(node?.['enum']) &&
      (node['enum'] as unknown[]).length === 1 &&
      (node['enum'] as unknown[])[0] === true);

  let root = schema;
  if (branches !== undefined) {
    const success = branches.filter((branch) => {
      const ok = (branch['properties'] as Record<string, unknown> | undefined)?.['ok'] as
        Record<string, unknown> | undefined;
      return ok !== undefined && isOkTrue(ok);
    });
    if (success.length !== 1) return undefined;
    root = success[0] as Record<string, unknown>;
  }

  const properties = root['properties'] as Record<string, unknown> | undefined;
  if (properties === undefined || properties['ok'] === undefined) return root;

  const { ok: _ok, ...rest } = properties;
  const next: Record<string, unknown> = { ...root, properties: rest };
  if (Array.isArray(root['required'])) {
    const required = (root['required'] as string[]).filter((name) => name !== 'ok');
    if (required.length > 0) next['required'] = required;
    else delete next['required'];
  }
  return next;
}

/**
 * Replaces a nested object that IS a `@bkdash/contracts` export with a `$ref`
 * to that export's component (P0.1).
 *
 * A response such as `OrderGetResponse` embeds an order snapshot; left inline,
 * the generated client gets a copy of `OrderSnapshot` inside every response
 * that carries one, and two copies drift the day one route reshapes its copy.
 * The shapes come from the contract itself, so a nested match is exactly the
 * same schema, only named.
 */
function canonicalizeNested(document: OpenAPIObject): void {
  const shapes = new Map<string, string>();
  // Key order is an artefact of how zod walked the tree, not of the shape: a
  // nested snapshot rendered inside its parent can order `required` before
  // `properties` where the standalone export does the opposite.
  const keyOf = (value: unknown): string =>
    JSON.stringify(value, (_key, node: unknown) =>
      node !== null && typeof node === 'object' && !Array.isArray(node)
        ? Object.fromEntries(
            Object.entries(node as Record<string, unknown>).sort(([a], [b]) =>
              a < b ? -1 : 1,
            ),
          )
        : node,
    );

  for (const [exportName, value] of Object.entries(contracts)) {
    const isZod =
      typeof value === 'object' && value !== null && '_zod' in (value as object);
    if (!exportName.endsWith('Schema') || !isZod) continue;
    const json = z.toJSONSchema(value as z.ZodType, {
      io: 'output',
      target: 'openapi-3.0',
    });
    const name = componentNameOf(exportName);
    if (!shapes.has(keyOf(json))) shapes.set(keyOf(json), name);
  }

  const rewrite = (node: Record<string, unknown>, owner: string, depth = 0): void => {
    if (depth > 24) return;
    const shared = shapes.get(keyOf(node));
    if (shared !== undefined && shared !== owner) {
      // The target must exist, or the document points at nothing: a contract
      // export that no operation returns alone still gets its component here.
      schemas[shared] ??= { ...node };
      for (const key of Object.keys(node)) delete node[key];
      node['$ref'] = `#/components/schemas/${shared}`;
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== null && typeof item === 'object') {
            rewrite(item as Record<string, unknown>, owner, depth + 1);
          }
        }
      } else if (value !== null && typeof value === 'object') {
        rewrite(value as Record<string, unknown>, owner, depth + 1);
      }
    }
  };

  const schemas = document.components?.schemas ?? {};
  // Two passes: naming a child can expose its parent as a known shape.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [name, schema] of Object.entries(schemas)) {
      rewrite(schema as Record<string, unknown>, name);
    }
  }
}

/**
 * Every `$ref` in the document that names no `components.schemas` entry: a
 * generated client cannot resolve one, and a renamed component leaves one.
 */
function danglingRefs(document: OpenAPIObject): string[] {
  const schemas = document.components?.schemas ?? {};
  const names = [...JSON.stringify(document).matchAll(/#\/components\/schemas\/([A-Za-z0-9_.-]+)/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
  return [...new Set(names)].filter((name) => schemas[name] === undefined);
}

/**
 * Registers [schema] under [baseName] and answers the `$ref` (P0.1).
 *
 * A shape registered under that name before is reused as-is; a DIFFERENT shape
 * that wants the same name takes the next suffix rather than overwriting a
 * component another route already points at.
 */
function componentRef(
  document: OpenAPIObject,
  baseName: string,
  schema: Record<string, unknown>,
): string {
  document.components ??= {};
  const schemas = (document.components.schemas ??= {});
  const shape = JSON.stringify(schema);

  let name = baseName;
  for (let suffix = 2; schemas[name] !== undefined; suffix += 1) {
    if (JSON.stringify(schemas[name]) === shape) {
      return `#/components/schemas/${name}`;
    }
    name = `${baseName}_${suffix}`;
  }
  schemas[name] = schema;
  return `#/components/schemas/${name}`;
}

/**
 * The inline request and response schemas left in the document (P0.1): an
 * operation body that is not a `$ref` has no name for the generated client.
 */
function countInlineSchemas(document: OpenAPIObject): number {
  let inline = 0;
  const check = (schema: unknown): void => {
    if (schema === undefined) return;
    if (typeof (schema as { $ref?: unknown }).$ref === 'string') return;
    inline += 1;
  };
  const paths = document.paths as Record<string, Record<string, unknown>>;
  for (const item of Object.values(paths)) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = item[method] as
        | {
            requestBody?: { content?: Record<string, { schema?: unknown }> };
            responses?: Record<
              string,
              { content?: Record<string, { schema?: unknown }> }
            >;
          }
        | undefined;
      if (operation === undefined) continue;
      check(operation.requestBody?.content?.['application/json']?.schema);
      for (const response of Object.values(operation.responses ?? {})) {
        check(response.content?.['application/json']?.schema);
      }
    }
  }
  return inline;
}

/** The response content for one operation, when the route's schema is known. */
type RouteSchemas = Map<
  string,
  {
    schema?: string;
    returned: { keys: string[]; spread: boolean } | null;
    body?: {
      schema?: string;
      omit?: string[];
      pick?: string[];
      partial?: boolean;
      unresolved?: string;
    };
  }
>;

/**
 * The response content for one operation, when it can be derived safely.
 * A route that reshapes its reply (renames or drops fields) is SKIPPED and
 * reported: its HTTP body is not the service schema minus `ok`, so it needs
 * an explicit `@ApiResponse`.
 */
function responseContentFor(
  operationId: string | undefined,
  routeSchemas: RouteSchemas,
): { content?: { name: string; schema: Record<string, unknown> }; skip?: string } {
  if (operationId === undefined) return { skip: 'no operationId' };
  const entry = routeSchemas.get(operationId);
  if (entry?.schema === undefined) {
    return { skip: 'no response schema on the handler' };
  }

  const exported = (contracts as Record<string, unknown>)[entry.schema];
  if (exported === undefined) return { skip: `unknown export ${entry.schema}` };

  const json = z.toJSONSchema(exported as z.ZodType, {
    io: 'output',
    target: 'openapi-3.0',
  }) as Record<string, unknown>;
  const shape = successShape(json);
  if (shape === undefined) return { skip: 'union without a single ok branch' };

  const returned = entry.returned;
  if (returned === null) return { content: { name: componentNameOf(entry.schema), schema: shape } };
  if (returned.spread) return { skip: 'the handler spreads an object' };

  const properties = shape['properties'] as Record<string, unknown> | undefined;
  if (properties === undefined) return { skip: 'the schema is not an object' };

  const reshaped = returned.keys.filter((key) => properties[key] === undefined);
  if (reshaped.length > 0) {
    return { skip: `the handler returns undocumented keys: ${reshaped.join(', ')}` };
  }

  // Only what the handler actually returns can be required.
  if (Array.isArray(shape['required'])) {
    const required = (shape['required'] as string[]).filter((name) => returned.keys.includes(name));
    if (required.length > 0) shape['required'] = required;
    else delete shape['required'];
  }
  return { content: { name: componentNameOf(entry.schema), schema: shape } };
}

/**
 * The request model: what the handler actually parses, taken from the zod
 * pipe it validates with. `io: 'input'` keeps the client-side shape (defaults
 * are not filled in, optional stays optional).
 */
function requestBodyFor(
  operationId: string | undefined,
  routeSchemas: RouteSchemas,
): { body?: Record<string, unknown>; name?: string; skip?: string } {
  if (operationId === undefined) return {};
  const descriptor = routeSchemas.get(operationId)?.body;
  if (descriptor === undefined) return {};

  if (descriptor.unresolved !== undefined) {
    return {
      skip: `body is parsed with ${descriptor.unresolved}, which is not a contract export`,
    };
  }
  if (descriptor.schema === undefined) return {};

  const found = (contracts as Record<string, unknown>)[descriptor.schema];
  if (found === undefined) {
    return { skip: `unknown body export ${descriptor.schema}` };
  }

  // `.omit()` / `.pick()` are how a controller drops the fields the gateway
  // supplies itself (actor, permissions), so the documented body is exactly
  // what a client must send.
  const mask = (keys: string[]): Record<string, true> =>
    Object.fromEntries(keys.map((key) => [key, true as const]));
  type ObjectSchema = {
    omit(input: unknown): unknown;
    pick(input: unknown): unknown;
    partial(): unknown;
  };
  let target: unknown = found;
  if (descriptor.omit !== undefined) {
    target = (target as ObjectSchema).omit(mask(descriptor.omit));
  }
  if (descriptor.pick !== undefined) {
    target = (target as ObjectSchema).pick(mask(descriptor.pick));
  }
  if (descriptor.partial === true) {
    target = (target as ObjectSchema).partial();
  }

  // The masked body is a shape of its own (the route drops what the gateway
  // supplies), so it is named after the message it came from plus `Request`.
  const masked =
    descriptor.omit !== undefined ||
    descriptor.pick !== undefined ||
    descriptor.partial === true;
  const name = `${componentNameOf(descriptor.schema)}${masked ? 'Request' : ''}`;

  return {
    name,
    body: z.toJSONSchema(target as z.ZodType, {
      io: 'input',
      target: 'openapi-3.0',
    }) as Record<string, unknown>,
  };
}

const config: AppConfig = {
  port: 0,
  logLevel: 'silent',
  baseCurrency: 'SYP',
  secondaryCurrency: 'USD',
  factoryTimezone: 'Asia/Damascus',
  payrollOvertimeCoefficient: 1.5,
};

/** A throwaway key pair: the generator never verifies a token. */
function generatedPublicKeyPem(): string {
  const { publicKey }: { publicKey: KeyObject } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

describe.skipIf(!OUTPUT)('the /v1 contract is generated from the gateway', () => {
  it('writes the OpenAPI document', async () => {
    const output = OUTPUT;
    if (output === undefined) throw new Error('OPENAPI_OUT is required');

    const auth = loadGatewayAuthConfig({
      GATEWAY_JWT_PUBLIC_KEY: generatedPublicKeyPem(),
      GATEWAY_JWT_KID: 'contract-generation',
      GATEWAY_JWT_ISSUER: 'bkdash-auth',
    });
    const runtime = loadGatewayRuntimeConfig({});
    const logger = createLogger({ level: 'silent' });

    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot({
          config,
          logger,
          auth,
          runtime,
          // No Redis and no broker: the document only needs the routes.
          throttlerStorage: new ThrottlerStorageService(),
          revocationStore: new InMemoryRevocationStore(),
        }),
      ],
    }).compile();

    const app: INestApplication = moduleRef.createNestApplication();
    // Sets the /v1 global prefix, which is what the document must show.
    configureGatewayApp(app, auth.cors);
    await app.init();

    // `configureGatewayApp` already built one document for /docs; build the
    // one we serialize through the same builder so nothing differs.
    const document = buildOpenApiDocument(app);

    // The contract is the PUBLIC /v1 surface: the probes, /metrics and the
    // bare root live outside it (they are excluded from the global prefix).
    // Stable output: sorted paths keep the diff of a route change small.
    document.paths = Object.fromEntries(
      Object.entries(document.paths)
        .filter(([path]) => path.startsWith('/v1/'))
        .sort(([a], [b]) => a.localeCompare(b)),
    );

    // Response models: the contract schema each controller validates the
    // service reply with, minus `ok` (see successShape). A route that already
    // documents its schema with @ApiResponse keeps that one.
    const routeSchemas = collectRouteSchemas(
      resolve(REPO_ROOT, 'apps/gateway/src'),
    ) as RouteSchemas;

    // Security metadata (P0.1): `x-permission` (and `x-roles` when a route
    // narrows by role) come from the gateway's OWN decorators, so the published
    // contract cannot drift from what the guards enforce. A public route loses
    // its inherited `security`, which is what tells the client "no token".
    const routeMeta = collectRouteMeta(resolve(REPO_ROOT, 'apps/gateway/src'));
    const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
    let operationsSeen = 0;
    let securityDeclared = 0;
    let failuresDeclared = 0;

    for (const item of Object.values(document.paths)) {
      for (const method of METHODS) {
        const operation = item[method];
        if (operation === undefined) continue;
        operationsSeen += 1;
        const target = operation as OperationObject & Record<string, unknown>;
        const meta = routeMeta.get(target.operationId ?? '') ?? {
          public: false,
          permissions: [],
          roles: [],
        };
        target['x-permission'] = meta.permissions;
        if (meta.roles.length > 0) target['x-roles'] = meta.roles;
        if (meta.public) target.security = [];
        if (Array.isArray(target['x-permission'])) securityDeclared += 1;

        const responses = operation.responses;
        if (
          responses['400'] !== undefined &&
          responses['429'] !== undefined &&
          responses['500'] !== undefined &&
          responses['503'] !== undefined
        ) {
          failuresDeclared += 1;
        }
      }
    }
    console.log(
      `security metadata: ${securityDeclared}/${operationsSeen} operations declare x-permission; ` +
        `${failuresDeclared}/${operationsSeen} document the failure envelope`,
    );

    let documented = 0;
    let bodiesDocumented = 0;
    const skipped: string[] = [];
    const skippedBodies: string[] = [];

    for (const pathItem of Object.values(document.paths)) {
      for (const operation of Object.values(pathItem)) {
        // Request models first: the same zod schema the pipe parses.
        const derivedBody = requestBodyFor(
          (operation as { operationId?: string }).operationId,
          routeSchemas,
        );
        const currentBody = (
          operation as { requestBody?: { content?: Record<string, { schema?: unknown }> } }
        ).requestBody;
        if (
          derivedBody.body !== undefined &&
          currentBody?.content?.['application/json']?.schema === undefined
        ) {
          (operation as { requestBody?: unknown }).requestBody = {
            required: true,
            content: {
              'application/json': {
                schema: {
                  $ref: componentRef(document, derivedBody.name!, derivedBody.body),
                },
              },
            },
          };
          bodiesDocumented += 1;
        } else if (currentBody?.content?.['application/json']?.schema !== undefined) {
          bodiesDocumented += 1;
        } else if (derivedBody.skip !== undefined) {
          skippedBodies.push(
            `${(operation as { operationId?: string }).operationId}: ${derivedBody.skip}`,
          );
        }

        const responses = (operation as { responses?: Record<string, unknown> }).responses;
        if (responses === undefined) continue;

        const successStatus = Object.keys(responses).find((status) => status.startsWith('2'));
        if (successStatus === undefined) continue;

        const response = responses[successStatus] as {
          description?: string;
          content?: Record<string, unknown>;
        };
        if (response.description === '' || response.description === undefined) {
          response.description = 'The answer';
        }
        const derived = responseContentFor(
          (operation as { operationId?: string }).operationId,
          routeSchemas,
        );
        const existing = response.content?.['application/json'] as { schema?: unknown } | undefined;
        const existingSchema = existing?.schema as Record<string, unknown> | undefined;

        // A hand-written `{ type: 'object', example }` describes no fields:
        // the Dart client gets an untyped model from it, so it does not count
        // as documented. The derived model replaces it, keeping the example.
        const isBareSchema =
          existingSchema !== undefined &&
          !('properties' in existingSchema) &&
          !('$ref' in existingSchema) &&
          !('allOf' in existingSchema) &&
          !('anyOf' in existingSchema) &&
          !('oneOf' in existingSchema) &&
          !('items' in existingSchema);

        if (existingSchema !== undefined && !isBareSchema) {
          // A modelled hand-written @ApiResponse wins; it is not a gap.
          documented += 1;
        } else if (derived.content !== undefined) {
          // The example travels WITH the component: a `$ref` cannot carry a
          // sibling `example` in OpenAPI 3.0.
          const example = existingSchema?.['example'];
          const shape =
            example === undefined
              ? derived.content.schema
              : { ...derived.content.schema, example };
          response.content = {
            ...response.content,
            'application/json': {
              schema: { $ref: componentRef(document, derived.content.name, shape) },
            },
          };
          documented += 1;
        } else if (isBareSchema) {
          skipped.push(`${operation.operationId}: the hand-written schema is a bare object`);
        } else {
          skipped.push(`${operation.operationId}: ${derived.skip}`);
        }
      }
    }
    console.log(`response models: ${documented} documented, ${skipped.length} skipped`);
    for (const line of skipped) console.log(`  skipped ${line}`);
    console.log(`request models: ${bodiesDocumented} documented, ${skippedBodies.length} skipped`);
    for (const line of skippedBodies) console.log(`  skipped body ${line}`);

    // The gate: a route without a request or response model is a route the
    // generated Dart client cannot call. Document it instead of shipping it.
    expect(skipped, 'every operation needs a response model').toEqual([]);
    expect(skippedBodies, 'every body needs a request model').toEqual([]);
    expect(securityDeclared, 'every operation declares x-permission').toBe(operationsSeen);
    expect(failuresDeclared, 'every operation documents 400/429/500/503').toBe(operationsSeen);
    expect(document.servers?.length, 'the document names its deployment').toBeGreaterThan(0);
    expect(
      document.components?.schemas?.['ErrorEnvelope'],
      'the shared error envelope is one component schema',
    ).toBeDefined();
    const operationCount = Object.values(document.paths).reduce(
      (total, item) => total + Object.keys(item).length,
      0,
    );
    expect(operationCount).toBeGreaterThan(100);

    // The derivation above writes a schema into the body of the route that
    // already had one, so it can reintroduce an inline model after the
    // conventions moved them (P0.1). The gate below would catch one, but
    // naming it here is what the committed file gets.
    hoistInlineSchemas(document);
    canonicalizeNested(document);

    const inline = countInlineSchemas(document);
    console.log(`inline bodies: ${inline} (every one must be a $ref)`);
    expect(inline, 'every request and response body is a named schema').toBe(0);

    const dangling = danglingRefs(document);
    console.log(`dangling refs: ${dangling.length}`);
    expect(dangling, 'every $ref names a component that exists').toEqual([]);

    await writeFile(
      resolve(process.cwd(), output),
      `${JSON.stringify(document, null, 2)}\n`,
      'utf8',
    );
    await app.close();
  }, 120_000);
});
