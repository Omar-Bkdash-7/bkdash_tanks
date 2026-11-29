#!/usr/bin/env node
/**
 * Maps every gateway route to the zod response schema the controller uses to
 * validate the service reply.
 *
 * The HTTP body of a route is that reply minus its `ok` discriminator (the
 * controllers strip `ok` and return the rest), so the SAME schema documents
 * the response in OpenAPI — one source of truth for the contract and the
 * runtime check. `openapi.generate.e2e-spec.ts` calls this scanner and
 * attaches the converted schema to the operation.
 *
 * It is a static scan of `*.controller.ts` (no app boot, no broker): for each
 * class method carrying exactly one HTTP verb decorator it looks, in order,
 * for
 *   1. an object property `response: <Identifier>` (the `this.rpc.call({...})`
 *      call), or
 *   2. exactly one identifier imported from `@bkdash/contracts` whose name
 *      ends in `ResponseSchema` or `ReportSchema` (the shape `this.report(...)`
 *      passes as an argument).
 *
 * Anything ambiguous is skipped rather than guessed — a wrong response model
 * is worse for the generated client than a missing one.
 *
 * Usage: node scripts/openapi-route-schemas.mjs [--report]
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HTTP_VERBS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete']);
const RESPONSE_SCHEMA_NAME = /(ResponseSchema|ReportSchema)$/;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'generated' || entry.name === 'node_modules') continue;
      yield* walk(path);
    } else if (entry.name.endsWith('.controller.ts')) {
      yield path;
    }
  }
}

function decoratorName(decorator) {
  const expression = decorator.expression;
  const target = ts.isCallExpression(expression) ? expression.expression : expression;
  return ts.isIdentifier(target) ? target.text : undefined;
}

function httpVerbs(method) {
  const decorators = ts.canHaveDecorators(method) ? (ts.getDecorators(method) ?? []) : [];
  const verbs = [];
  for (const decorator of decorators) {
    const name = decoratorName(decorator);
    if (name !== undefined && HTTP_VERBS.has(name)) verbs.push(name.toUpperCase());
  }
  return verbs;
}

/** Every `response: <Identifier>` property in the method body. */
function explicitResponseSchemas(body, contractIdentifiers) {
  const found = [];
  if (body === undefined) return found;

  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === 'response' && ts.isIdentifier(node.initializer)) {
        const name = node.initializer.text;
        if (contractIdentifiers.has(name)) found.push(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

/**
 * The keys of the object the method returns, when EVERY top-level return is an
 * object literal. `null` means "not analysable" (it returns the RPC result or
 * a call directly), and `spread` means a `...x` inside the literal hides keys.
 *
 * This is what keeps the derived response model honest: when a route reshapes
 * the reply (renames or drops fields), the schema alone would describe the
 * wrong body.
 */
function returnedObjectKeys(body) {
  if (body === undefined) return null;

  const keys = new Set();
  let objectReturns = 0;
  let otherReturns = 0;
  let spread = false;

  const visit = (node) => {
    // Never look inside a nested function: those `return`s belong to callbacks
    // (`.map((item) => ...)`), not to the handler's answer.
    if (node !== body && ts.isFunctionLike(node)) return;

    if (ts.isReturnStatement(node)) {
      const expression = node.expression;
      if (expression !== undefined && ts.isObjectLiteralExpression(expression)) {
        objectReturns += 1;
        for (const property of expression.properties) {
          if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name)) {
            keys.add(property.name.text);
          } else if (ts.isShorthandPropertyAssignment(property)) {
            keys.add(property.name.text);
          } else if (ts.isSpreadAssignment(property)) {
            spread = true;
          }
        }
      } else {
        otherReturns += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);

  if (objectReturns === 0 || otherReturns > 0) return null;
  return { keys: [...keys], spread };
}

/**
 * The contract schema a handler parses its JSON body with, from
 * `@Body(new ZodValidationPipe(someSchema))`. Only a bare identifier is read:
 * a local expression (`base.omit({...})`) cannot be evaluated here, and is
 * reported so the controller can document it with `@ApiBody` instead.
 */
/**
 * `base.omit({ a: true, b: true })` / `base.pick({...})` is how a controller
 * drops the fields the gateway supplies itself (actor, permissions). Pattern
 * matching keeps that exact: the documented body is the contract schema with
 * those keys removed, not the full service message.
 */
function deriveOmitPick(text) {
  let compact = text.replace(/\s+/g, '');
  let partial = false;
  // `.strict()` changes validation, not the shape; `.partial()` makes every
  // field optional and IS part of the shape a client sees.
  for (;;) {
    if (compact.endsWith('.strict()')) {
      compact = compact.slice(0, -'.strict()'.length);
    } else if (compact.endsWith('.partial()')) {
      compact = compact.slice(0, -'.partial()'.length);
      partial = true;
    } else {
      break;
    }
  }
  const match = /^([A-Za-z_$][\w$]*)\.(omit|pick)\(\{([^}]*)\}\)$/.exec(compact);
  if (match === null) return undefined;
  const keys = [];
  for (const entry of match[3].split(',')) {
    // A trailing comma is normal in a multi-line mask.
    if (entry === '') continue;
    const pair = /^([A-Za-z_$][\w$]*):true$/.exec(entry);
    if (pair === null) return undefined;
    keys.push(pair[1]);
  }
  if (keys.length === 0) return undefined;
  return { base: match[1], operation: match[2], keys, partial };
}

/** Module-level `const NAME = initializer` of one controller file. */
function localSchemaInitializers(sourceFile) {
  const initializers = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      if (declaration.initializer === undefined) continue;
      initializers.set(declaration.name.text, declaration.initializer.getText());
    }
  }
  return initializers;
}

function bodySchemaOf(member, contractIdentifiers, localInitializers) {
  for (const parameter of member.parameters) {
    const decorators = ts.canHaveDecorators(parameter) ? (ts.getDecorators(parameter) ?? []) : [];
    for (const decorator of decorators) {
      const call = decorator.expression;
      if (!ts.isCallExpression(call)) continue;
      if (!ts.isIdentifier(call.expression) || call.expression.text !== 'Body') {
        continue;
      }
      const pipe = call.arguments[0];
      if (pipe === undefined || !ts.isNewExpression(pipe)) continue;
      const arg = pipe.arguments?.[0];
      if (arg === undefined || !ts.isIdentifier(arg)) continue;
      if (contractIdentifiers.has(arg.text)) return { schema: arg.text };

      const initializer = localInitializers.get(arg.text);
      const derived = initializer === undefined ? undefined : deriveOmitPick(initializer);
      if (derived !== undefined && contractIdentifiers.has(derived.base)) {
        return {
          schema: derived.base,
          ...(derived.operation === 'omit' ? { omit: derived.keys } : { pick: derived.keys }),
          ...(derived.partial ? { partial: true } : {}),
        };
      }
      return { unresolved: arg.text };
    }
  }
  return undefined;
}

/** Contract identifiers of response shape used anywhere in the method body. */
function usedResponseSchemas(body, contractIdentifiers) {
  const found = new Set();
  if (body === undefined) return [];

  const visit = (node) => {
    if (
      ts.isIdentifier(node) &&
      contractIdentifiers.has(node.text) &&
      RESPONSE_SCHEMA_NAME.test(node.text)
    ) {
      found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return [...found];
}

function parseController(file) {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const contractIdentifiers = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const module = statement.moduleSpecifier;
    if (!ts.isStringLiteral(module) || module.text !== '@bkdash/contracts') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      contractIdentifiers.add((element.propertyName ?? element.name).text);
    }
  }

  const localInitializers = localSchemaInitializers(source);

  /** @type {Array<{operationId: string, schema?: string, returned?: {keys: string[], spread: boolean} | null, body?: {schema?: string, omit?: string[], pick?: string[], unresolved?: string}, reason?: string}>} */
  const routes = [];
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
    const className = statement.name.text;

    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || member.name === undefined) continue;
      if (!ts.isIdentifier(member.name)) continue;
      const verbs = httpVerbs(member);
      if (verbs.length !== 1) continue;

      const operationId = `${className}_${member.name.text}`;
      const explicit = explicitResponseSchemas(member.body, contractIdentifiers);
      const used = usedResponseSchemas(member.body, contractIdentifiers);
      const returned = returnedObjectKeys(member.body);
      const body = bodySchemaOf(member, contractIdentifiers, localInitializers);

      if (explicit.length === 1) {
        routes.push({ operationId, schema: explicit[0], returned, body });
      } else if (explicit.length === 0 && used.length === 1) {
        routes.push({ operationId, schema: used[0], returned, body });
      } else {
        routes.push({
          operationId,
          reason:
            explicit.length > 1
              ? `several response schemas: ${explicit.join(', ')}`
              : used.length > 1
                ? `several candidates: ${used.join(', ')}`
                : 'no response schema in the method',
        });
      }
    }
  }
  return routes;
}

/**
 * @param {string} sourceDir absolute path of apps/gateway/src
 * @returns {Map<string, {schema?: string, returned: {keys: string[], spread: boolean} | null, body?: string}>}
 *   operationId → the contract schema export name, the shape of the object
 *   the handler returns (null when it passes the reply through), and the
 *   schema it parses its body with (a leading `!` marks an expression that
 *   could not be resolved to a contract identifier).
 */
export function collectRouteSchemas(sourceDir) {
  const map = new Map();
  for (const file of walk(sourceDir)) {
    for (const route of parseController(file)) {
      if (route.schema === undefined && route.body === undefined) continue;
      map.set(route.operationId, {
        schema: route.schema,
        returned: route.returned ?? null,
        body: route.body,
      });
    }
  }
  return map;
}

/**
 * `@Public` / `@Roles` / `@RequirePermissions` on one class or method.
 *
 * The arguments are read as string literals: the decorators are typed with the
 * `Permission` union from `@bkdash/common`, so every call site passes one.
 */
function authOf(node) {
  const decorators = ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
  let isPublic = false;
  const permissions = [];
  const roles = [];
  for (const decorator of decorators) {
    const call = decorator.expression;
    const args =
      ts.isCallExpression(call) && call.arguments.every((arg) => ts.isStringLiteral(arg))
        ? call.arguments.map((arg) => arg.text)
        : [];
    switch (decoratorName(decorator)) {
      case 'Public':
        isPublic = true;
        break;
      case 'RequirePermissions':
        permissions.push(...args);
        break;
      case 'Roles':
        roles.push(...args);
        break;
      default:
        break;
    }
  }
  return { isPublic, permissions, roles };
}

/**
 * The security metadata of every route, keyed by the Swagger `operationId`
 * (`ClassName_method`). `openapi.generate.e2e-spec.ts` attaches it as
 * `x-permission` / `x-roles` and clears `security` for a public route, so the
 * published contract states exactly what the guards enforce (P0.1) instead of
 * a hand-kept copy.
 *
 * EVERY route is reported (unlike {@link collectRouteSchemas}, which skips a
 * route without a derivable model): an operation without x-permission would be
 * indistinguishable from one that forgot it.
 *
 * @param {string} sourceDir absolute path of apps/gateway/src
 * @returns {Map<string, {public: boolean, permissions: string[], roles: string[]}>}
 */
export function collectRouteMeta(sourceDir) {
  const map = new Map();
  for (const file of walk(sourceDir)) {
    const text = readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const statement of source.statements) {
      if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
      const className = statement.name.text;
      const classAuth = authOf(statement);
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
        if (httpVerbs(member).length !== 1) continue;
        const methodAuth = authOf(member);
        map.set(`${className}_${member.name.text}`, {
          public: classAuth.isPublic || methodAuth.isPublic,
          permissions: [...new Set([...classAuth.permissions, ...methodAuth.permissions])],
          roles: [...new Set([...classAuth.roles, ...methodAuth.roles])],
        });
      }
    }
  }
  return map;
}

/** The full report (mapped and skipped), for maintenance and diagnostics. */
export function reportRouteSchemas(sourceDir) {
  const rows = [];
  for (const file of walk(sourceDir)) {
    for (const route of parseController(file)) {
      rows.push({ file: relative(sourceDir, file), ...route });
    }
  }
  return rows;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceDir = fileURLToPath(new URL('../apps/gateway/src', import.meta.url));
  const rows = reportRouteSchemas(sourceDir);
  const mapped = rows.filter((row) => row.schema !== undefined);
  const skipped = rows.filter((row) => row.schema === undefined);
  console.log(`routes: ${rows.length}, mapped: ${mapped.length}, skipped: ${skipped.length}`);
  if (process.argv.includes('--report')) {
    for (const row of skipped) {
      console.log(`SKIP ${row.operationId} (${row.file}): ${row.reason}`);
    }
  }
}
