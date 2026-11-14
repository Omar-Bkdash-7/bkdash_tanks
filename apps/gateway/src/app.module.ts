import {
  MiddlewareConsumer,
  Module,
  NestModule,
  type DynamicModule,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Reflector } from '@nestjs/core';
import type { Logger as PinoLogger } from 'pino';
import {
  ConfigModule,
  CorrelationIdMiddleware,
  HealthModule,
  LoggingModule,
  type AppConfig,
} from '@bkdash/common';
import { JwtAuthGuard } from './auth/jwt-auth.guard.js';
import { JwtVerifier } from './auth/jwt-verifier.js';
import { PermissionsGuard } from './auth/permissions.guard.js';
import { RolesGuard } from './auth/roles.guard.js';
import type { GatewayAuthConfig } from './auth/gateway-auth.config.js';
import { AppController } from './app.controller.js';

/**
 * The gateway skeleton (docs/tasks/m1.md M1.7): the ONLY REST entry of
 * bkdash. It verifies JWTs locally with the auth public key — it has NO
 * database and registers NO readiness indicator (docs/design/16-libs.md:
 * "the gateway registers no database health indicator"), its
 * `/health/ready` answering from the process alone.
 *
 * The security stack is global by construction: JwtAuthGuard → RolesGuard
 * → PermissionsGuard run on EVERY route; `@Public`, `@Roles` and
 * `@RequirePermissions` opt a route out or narrow it. The correlation-id
 * middleware opens the AsyncLocalStorage scope every log line and the
 * error envelope report (16-libs.md).
 */
@Module({})
export class AppModule implements NestModule {
  /**
   * `main.ts` validates the environment first and shares the same
   * validated config, logger and auth material with the framework.
   */
  static forRoot(options: {
    config: AppConfig;
    logger: PinoLogger;
    auth: GatewayAuthConfig;
  }): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({ config: options.config }),
        LoggingModule.forRoot({ logger: options.logger }),
        // No readiness indicators registered — the gateway owns no
        // database (docs/design/16-libs.md).
        HealthModule.forRoot(),
      ],
      controllers: [AppController],
      providers: [
        { provide: JwtVerifier, useValue: new JwtVerifier(options.auth) },
        JwtAuthGuard,
        RolesGuard,
        PermissionsGuard,
        // Global, in this order: identity first, then role, then
        // permission — each one narrows what the previous one let in.
        { provide: APP_GUARD, useExisting: JwtAuthGuard },
        { provide: APP_GUARD, useExisting: RolesGuard },
        { provide: APP_GUARD, useExisting: PermissionsGuard },
        { provide: Reflector, useValue: new Reflector() },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Every request gets a correlation id carried by AsyncLocalStorage.
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
