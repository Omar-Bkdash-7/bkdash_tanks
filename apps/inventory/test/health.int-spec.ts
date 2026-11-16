import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HealthIndicatorService } from '@nestjs/terminus';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import {
  AllExceptionsFilter,
  HealthModule,
  PostgresHealthIndicator,
} from '@bkdash/common';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

/**
 * M0.5 verification: with the Postgres readiness indicator registered,
 * `/health/ready` must return 200 while the container runs and 503 once it is
 * stopped (docs/tasks/m0.md).
 */
describe('health /health/ready with a real PostgreSQL (integration)', () => {
  let app: INestApplication<App>;
  let postgres: StartedPostgres;

  const ready = () => request(app.getHttpServer()).get('/health/ready');

  beforeAll(async () => {
    postgres = await startPostgres();

    const moduleRef = await Test.createTestingModule({
      imports: [
        HealthModule.forRoot({
          indicators: [
            new PostgresHealthIndicator(
              new HealthIndicatorService(),
              postgres.url,
              2_000,
            ),
          ],
        }),
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  it('reports 200 while the PostgreSQL container is running', async () => {
    const response = await ready().expect(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.details?.postgres?.status).toBe('up');
  });

  it('reports 503 with the Terminus error payload once the container is stopped', async () => {
    await postgres.stop();
    const response = await ready().expect(503);
    // The documented Terminus contract passes through the envelope filter.
    expect(response.body.status).toBe('error');
    expect(response.body.error?.postgres).toBeDefined();
    expect(response.body.details?.postgres).toBeDefined();
    expect(JSON.stringify(response.body)).toContain('postgres');
  });

  it('exposes liveness independently of PostgreSQL state', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/live')
      .expect(200);
    expect(response.body.status).toBe('ok');
  });

  afterAll(async () => {
    await app.close();
  });
});
