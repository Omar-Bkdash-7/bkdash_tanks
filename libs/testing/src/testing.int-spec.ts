import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import {
  startPostgres,
  startRedis,
  type StartedPostgres,
  type StartedRedis,
} from './index.js';

describe('startPostgres (Testcontainers helper)', () => {
  let postgres: StartedPostgres;

  it('starts a working PostgreSQL and reports its connection URL', async () => {
    postgres = await startPostgres();

    expect(postgres.port).toBeGreaterThan(0);
    expect(postgres.url).toMatch(/^postgres:\/\//);

    const pool = new Pool({ connectionString: postgres.url });
    const result = await pool.query('SELECT 1 AS one');
    expect(result.rows[0]?.one).toBe(1);
    await pool.end();
  });

  afterAll(async () => {
    await postgres?.stop();
  });
});

describe('startRedis (Testcontainers helper)', () => {
  let redis: StartedRedis;

  it('starts a working Redis and reports its connection URL', async () => {
    redis = await startRedis();

    expect(redis.port).toBeGreaterThan(0);
    expect(redis.url).toMatch(/^redis:\/\//);

    const client = new Redis(redis.url);
    expect(await client.ping()).toBe('PONG');
    client.disconnect();
  });

  afterAll(async () => {
    await redis?.stop();
  });
});
