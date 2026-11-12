import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { loadAuthRuntimeConfig } from './config/auth.config.js';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: an invalid environment never starts the
  // app — the HTTP config AND the M1.4 auth runtime (broker, OTP policy,
  // JWT keys) are validated in one pass each, aggregated.
  const config = loadConfig();
  const auth = loadAuthRuntimeConfig();
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({ config, logger, auth }),
    { logger: new PinoLoggerService(logger) },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  // Clean shutdown cancels the RPC consumers and closes the broker channel
  // (AuthRpcRunner.onApplicationShutdown).
  app.enableShutdownHooks();
  await app.listen(config.port);
}

await bootstrap();
