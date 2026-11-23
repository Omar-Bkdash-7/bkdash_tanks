import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import type { INestApplication } from '@nestjs/common';
import { HealthModule } from './health.module.js';
import { markShuttingDown, resetShutdownState } from './shutdown.js';

/**
 * M6.2: /health/ready answers 200 while the app serves and 503 once SIGTERM
 * has started the close, whatever the registered indicators say.
 */
describe('health /health/ready while draining', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        HealthModule.forRoot({
          indicators: [
            {
              key: 'fake',
              check: () => Promise.resolve({ fake: { status: 'up' } }),
            },
          ],
        }),
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    resetShutdownState();
    await app.close();
  });

  it('is 200 with every indicator up', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200);
    expect(response.body.details.fake.status).toBe('up');
  });

  it('is 503 with a shutdown check after SIGTERM', async () => {
    markShuttingDown();
    const response = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(response.body.status).toBe('error');
    expect(response.body.error.shutdown.status).toBe('down');
  });
});
