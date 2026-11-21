import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({
      config,
      logger,
      ...(process.env['DATABASE_URL']
        ? { prismaUrl: process.env['DATABASE_URL'] }
        : {}),
      ...(process.env['HR_RABBITMQ_URL']
        ? { rabbitUrl: process.env['HR_RABBITMQ_URL'] }
        : {}),
    }),
    { logger: new PinoLoggerService(logger) },
  );
  // The RPC runner's supervisor closes its connection on a normal shutdown.
  app.enableShutdownHooks();
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(config.port);
}

await bootstrap();
