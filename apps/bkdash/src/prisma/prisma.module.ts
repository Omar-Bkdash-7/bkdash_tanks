import { Global, Module, type DynamicModule } from '@nestjs/common';
import {
  PRISMA_CONNECTION_STRING,
  PrismaService,
} from './prisma.service.js';

/**
 * Per-service Prisma module (the M0.6 pattern of record, ADR-002). It is
 * **opt-in**: a service that (still) runs without a database simply does not
 * import it, which keeps booting without any connection attempt.
 *
 * `forRoot({ url })` accepts an explicit connection string (used by database
 * integration tests with Testcontainers); otherwise `DATABASE_URL` is read.
 */
@Global()
@Module({})
export class PrismaModule {
  static forRoot(options: { url?: string } = {}): DynamicModule {
    return {
      module: PrismaModule,
      global: true,
      providers: [
        {
          provide: PRISMA_CONNECTION_STRING,
          useValue: options.url ?? process.env['DATABASE_URL'],
        },
        PrismaService,
      ],
      exports: [PrismaService],
    };
  }
}

export { PrismaService } from './prisma.service.js';
