import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type {
  OpenAPIObject,
  OperationObject,
  ResponseObject,
} from '@nestjs/swagger';
import helmet from 'helmet';
import type { GatewayCorsConfig } from './auth/gateway-auth.config.js';

/**
 * The contract version in `docs/openapi/openapi.json` (`info.version`). It is
 * the CONTRACT version, not the application release: breaking changes inside
 * `/v1` are not released; they require `/v2` (docs/api/openapi.md).
 */
export const CONTRACT_VERSION = '1.0.0';

/** The HTTP verbs a path item can carry (the document's own operations). */
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * The shared error envelope, registered ONCE in
 * `components.schemas.ErrorEnvelope` so every documented failure of every
 * operation references one model (docs/api/openapi.md "Error envelope"). A
 * generated Dart client gets a single `ErrorEnvelope` class, not one inline
 * copy per status (P0.1).
 */
const ERROR_ENVELOPE_SCHEMA = {
  type: 'object',
  required: ['code', 'message', 'correlationId'],
  properties: {
    code: {
      type: 'string',
      example: 'insufficient_stock',
      description:
        'The stable machine key to branch on. See docs/openapi/error-codes.json.',
    },
    message: {
      type: 'string',
      example: 'Insufficient stock',
      description: 'English human-readable text, for logs and support.',
    },
    details: {
      type: 'object',
      additionalProperties: true,
      description:
        'Optional, code-specific. For a validation failure: one entry per field, ' +
        '{ path (dotted), code, message } — `code` is a catalogued field code.',
      example: {
        issues: [
          {
            path: 'lines.0.quantity',
            code: 'too_small',
            message: 'Too small: expected string to have >=1 characters',
          },
        ],
      },
    },
    correlationId: {
      type: 'string',
      example: '018f0000-0000-7cc2-9d3e-00000000c001',
      description: 'Ties the response to the server logs; quote it in a bug report.',
    },
  },
};

/**
 * The deployment(s) this document describes, from configuration (P0.1).
 *
 * `GATEWAY_PUBLIC_URLS` lists every environment this contract is published
 * for, comma separated, each entry `url` or `url|description` — the
 * production, staging and local origins explicitly, instead of whichever host
 * happened to run the generator. `GATEWAY_PUBLIC_URL` stays supported as the
 * single-origin form. With neither set, the document names the local origin
 * and says so, which is the truth for a laptop run.
 *
 * The `/v1` prefix is part of every path, so a server URL never carries it.
 */
function serversOf(): { url: string; description: string }[] {
  const normalize = (url: string): string => url.trim().replace(/\/+$/, '');

  const listed = process.env['GATEWAY_PUBLIC_URLS']?.trim() ?? '';
  const entries = listed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [url, ...rest] = entry.split('|').map((part) => part.trim());
      const description = rest.join('|');
      return {
        url: normalize(url ?? ''),
        description:
          description === ''
            ? 'A deployment serving this document; paths already include /v1.'
            : description,
      };
    })
    .filter((entry) => entry.url !== '');
  if (entries.length > 0) return entries;

  const single = process.env['GATEWAY_PUBLIC_URL']?.trim();
  if (single !== undefined && single !== '') {
    return [
      {
        url: normalize(single),
        description:
          'The deployment that generated this document (GATEWAY_PUBLIC_URL); ' +
          'paths already include /v1.',
      },
    ];
  }

  return [
    {
      url: 'http://localhost:3000',
      description:
        'The local development origin: this document was generated without ' +
        'GATEWAY_PUBLIC_URL(S). Paths already include /v1.',
    },
  ];
}

/** One documented failure: the shared envelope, no inline duplicate. */
function failure(description: string): ResponseObject {
  return {
    description,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
    },
  };
}

/**
 * Applies the conventions that hold for EVERY operation of the contract, so a
 * route cannot ship without them (P0.1):
 *
 * - `servers` names the deployment;
 * - `components.schemas.ErrorEnvelope` is registered once;
 * - every operation documents its plausible failures — 400 (schema), 401/403
 *   (only when secured), 404 (only when the path addresses one resource),
 *   409/422 (only for mutations), and 429/500/503 for all. A hand-written
 *   response for a status is never overwritten: the route's own wording wins.
 *
 * The set is deliberately the same everywhere instead of being tuned per
 * route: a client's error mapping should not depend on remembering which
 * endpoint validates a body. Absence of 409 on a GET is the only real signal,
 * and it is true by construction.
 */
export function applyContractConventions(document: OpenAPIObject): void {
  document.servers = serversOf();
  document.components ??= {};
  document.components.schemas ??= {};
  document.components.schemas['ErrorEnvelope'] = ERROR_ENVELOPE_SCHEMA;

  for (const [path, item] of Object.entries(document.paths)) {
    const addressesOne = /\{[^}]+\}/.test(path);
    for (const method of METHODS) {
      const operation: OperationObject | undefined = item[method];
      if (operation === undefined) continue;

      const responses = operation.responses;
      const secured = (operation.security ?? []).length > 0;
      const add = (status: string, description: string): void => {
        if (responses[status] === undefined) {
          responses[status] = failure(description);
        }
      };

      add('400', 'Body, query, path or header failed schema validation');
      if (secured) {
        add('401', 'Missing, invalid or revoked access token');
        // A claim narrower than the route's permission (e.g. a manual price
        // without sales:override-price) is a 403 even when the route itself
        // needs none.
        add('403', 'The caller lacks a required permission or claim');
      }
      if (addressesOne) {
        add('404', 'No matching resource (a foreign id is 404, never 403)');
      }
      if (method !== 'get') {
        add('409', 'The request clashes with the stored state, version or idempotency key');
        add('422', 'The request was well formed but a business rule refused it');
      }
      add('429', 'Rate limited; retry after the window');
      add('500', 'An internal error occurred');
      add('503', 'A dependent service did not answer');
    }
  }
}

/**
 * Builds the OpenAPI document from the routes the gateway actually
 * registered, then applies the contract-wide conventions above.
 * `scripts/openapi` (the `npm run openapi:generate` entry point) writes it to
 * `docs/openapi/openapi.json`, so the contract cannot drift from the code it
 * documents.
 */
export function buildOpenApiDocument(app: INestApplication) {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('bkdash API — /v1 contract')
      .setDescription(
        'The public REST contract for the Flutter app, generated from the ' +
          'gateway routes. See docs/api/openapi.md for the money conventions, ' +
          'pagination, sorting, filtering, the error-code catalog, the ' +
          'x-permission extension, and the versioning and deprecation policy. ' +
          'Start with GET /v1/config and GET /v1/me.',
      )
      .setVersion(CONTRACT_VERSION)
      .setLicense('UNLICENSED', 'https://github.com/Omar-Bkdash-7/bkdash_tanks_backend')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'authAccessToken',
      )
      .build(),
  );
  applyContractConventions(document);
  return document;
}

/**
 * The gateway's HTTP surface (docs/tasks/m1.md M1.7), applied by main.ts
 * AND by the tests so they exercise exactly the production wiring:
 *
 * - `helmet` security headers on every response;
 * - the CONFIGURABLE CORS policy from the environment (empty = disabled);
 * - the global path prefix `/v1` for every API route — the health probes
 *   (`/health/live`, `/health/ready`) are excluded: Kubernetes and the
 *   container HEALTHCHECK speak to them unprefixed;
 * - Swagger/OpenAPI at `/docs` (UI) and `/docs-json` (the schema).
 */
export function configureGatewayApp(
  app: INestApplication,
  cors: GatewayCorsConfig,
): void {
  app.use(helmet());

  if (cors.enabled) {
    app.enableCors({ origin: cors.origins });
  }

  app.setGlobalPrefix('v1', {
    // `/metrics` is the M6.9 scrape endpoint: it lives outside the versioned
    // API surface, exactly like the probes.
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  const document = buildOpenApiDocument(app);
  SwaggerModule.setup('docs', app, document);
}
