import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { AppModule } from './app.module.js';
import { configureSalesMoney } from './money/configure.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  // Money needs the deployment's currency pair before any order is priced.
  configureSalesMoney(config);
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({
      config,
      logger,
      ...(process.env['DATABASE_URL']
        ? { prismaUrl: process.env['DATABASE_URL'] }
        : {}),
      ...(process.env['SALES_RABBITMQ_URL']
        ? { rabbitUrl: process.env['SALES_RABBITMQ_URL'] }
        : {}),
    }),
    { logger: new PinoLoggerService(logger) },
  );
  app.enableShutdownHooks();
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(config.port);
}

await bootstrap();
