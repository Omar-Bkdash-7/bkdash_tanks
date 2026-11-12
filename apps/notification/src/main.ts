import { NestFactory } from '@nestjs/core';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
  PinoLoggerService,
} from '@bkdash/common';
import { AppModule } from './app.module.js';
import { loadNotificationConfig } from './config/notification.config.js';

async function bootstrap(): Promise<void> {
  // Fail fast BEFORE booting Nest: invalid environment never starts the app.
  const config = loadConfig();
  const notification = loadNotificationConfig();
  const logger = createLogger({ level: config.logLevel });

  const app = await NestFactory.create(
    AppModule.forRoot({
      config,
      logger,
      notification,
      rabbitUrl: notification.rabbitUrl,
    }),
    { logger: new PinoLoggerService(logger) },
  );
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(config.port);
  // Shutdown must stop the OTP consumer cleanly (OtpCommandRunner hook).
  app.enableShutdownHooks();
}

await bootstrap();
