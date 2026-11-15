import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { AppModule } from './app.module.js';
import { loadGatewayAuthConfig } from './auth/gateway-auth.config.js';
import { loadGatewayRuntimeConfig } from './gateway-runtime.config.js';
import { configureGatewayApp } from './gateway.setup.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  const auth = loadGatewayAuthConfig();
  const runtime = loadGatewayRuntimeConfig();
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({ config, logger, auth, runtime }),
    { logger: new PinoLoggerService(logger) },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  // Clean shutdown cancels the revocation consumer and closes the broker
  // and Redis connections (SessionRevocationRunner.onApplicationShutdown).
  app.enableShutdownHooks();
  configureGatewayApp(app, auth.cors);
  await app.listen(config.port);
}

await bootstrap();
