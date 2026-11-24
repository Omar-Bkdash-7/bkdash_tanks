import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import type { GatewayCorsConfig } from './auth/gateway-auth.config.js';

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

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('bkdash gateway')
      .setDescription(
        'The only REST entry of bkdash: JWT-verified routes over the ' +
          'services behind RabbitMQ (docs/design/01-summary.md).',
      )
      .setVersion('0.1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        'authAccessToken',
      )
      .build(),
  );
  SwaggerModule.setup('docs', app, document);
}
