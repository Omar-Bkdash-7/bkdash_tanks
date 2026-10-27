import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import {
  AllExceptionsFilter,
  createLogger,
  loadConfig,
} from '@bkdash/common';
import { AppModule } from '../src/app.module.js';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const config = loadConfig();
    const logger = createLogger({ level: config.logLevel });
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule.forRoot({ config, logger })],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.init();
  });

  it('/ (GET)', async () => {
    const response = await request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
    // The correlation middleware mirrors the id back for tracing.
    expect(response.headers['x-correlation-id']).toBeDefined();
  });

  it('/health/live (GET) is always ok while the process runs', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/live')
      .expect(200);
    expect(response.body.status).toBe('ok');
  });

  it('/health/ready (GET) is ok with no indicators registered (default)', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200);
    expect(response.body.status).toBe('ok');
  });

  afterEach(async () => {
    await app.close();
  });
});
