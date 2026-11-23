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
    AppModule.forRoot({ config, logger }),
    { logger: new PinoLoggerService(logger) },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  // The generated services keep this: SIGTERM gets a clean close (M6.2).
  app.enableShutdownHooks();
  await app.listen(config.port);
}

await bootstrap();
