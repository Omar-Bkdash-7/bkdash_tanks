import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import type { GatewayCorsConfig } from './auth/gateway-auth.config.js';

/**
 * The contract version in `docs/openapi/openapi.json` (`info.version`). It is
 * the CONTRACT version, not the application release: breaking changes inside
 * `/v1` are not released; they require `/v2` (docs/api/openapi.md).
 */
export const CONTRACT_VERSION = '1.0.0';

/**
 * Builds the OpenAPI document from the routes the gateway actually
 * registered. `scripts/openapi` (the `npm run openapi:generate` entry point)
 * writes it to `docs/openapi/openapi.json`, so the contract cannot drift
 * from the code it documents.
 */
export function buildOpenApiDocument(app: INestApplication) {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('bkdash API — /v1 contract')
      .setDescription(
        'The public REST contract for the Flutter app, generated from the ' +
          'gateway routes. See docs/api/openapi.md for the money conventions, ' +
          'pagination, sorting, filtering, the error-code catalog, and the ' +
          'versioning and deprecation policy.',
      )
      .setVersion(CONTRACT_VERSION)
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'authAccessToken',
      )
      .build(),
  );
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
