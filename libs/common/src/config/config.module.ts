import { Inject, Injectable, Module, type DynamicModule } from '@nestjs/common';
import { CONFIG, loadConfig, type AppConfig } from './config.js';

/**
 * Typed accessor over the validated {@link AppConfig}. `value` is frozen —
 * configuration is read-only at runtime.
 */
@Injectable()
export class ConfigService {
  constructor(@Inject(CONFIG) readonly value: AppConfig) {}

  get config(): AppConfig {
    return this.value;
  }
}

/**
 * Provides the validated configuration. Reads process.env (and therefore
 * fails fast on invalid values) unless an already-validated config is passed.
 */
@Module({})
export class ConfigModule {
  static forRoot(options: { config?: AppConfig } = {}): DynamicModule {
    const config: AppConfig =
      options.config ?? loadConfig();

    return {
      module: ConfigModule,
      global: true,
      providers: [
        { provide: CONFIG, useValue: config },
        {
          provide: ConfigService,
          useFactory: (value: AppConfig) => new ConfigService(value),
          inject: [CONFIG],
        },
      ],
      exports: [CONFIG, ConfigService],
    };
  }
}
