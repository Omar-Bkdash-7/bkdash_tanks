import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';

/**
 * Pinned by tag — the steering rules forbid `latest` image tags.
 */
export const DEFAULT_REDIS_IMAGE = 'redis:8-alpine';

export interface StartRedisOptions {
  image?: string;
  /** Optional AUTH password for the Redis instance under test. */
  password?: string;
}

export interface StartedRedis {
  container: StartedRedisContainer;
  host: string;
  port: number;
  password?: string;
  /** `redis://` URL (with password auth when a password was set). */
  url: string;
  stop(): Promise<void>;
}

/**
 * Starts an ephemeral Redis container for integration tests. Callers own the
 * lifecycle and must call `stop()` (e.g. in `afterAll`); `stop()` is
 * idempotent.
 */
export async function startRedis(
  options: StartRedisOptions = {},
): Promise<StartedRedis> {
  const image = options.image ?? DEFAULT_REDIS_IMAGE;
  const password = options.password;

  const builder = new RedisContainer(image);
  const container: StartedRedisContainer = await (
    password ? builder.withPassword(password) : builder
  ).start();

  let stopped = false;
  return {
    container,
    host: container.getHost(),
    port: container.getPort(),
    password: password ?? container.getPassword(),
    url: container.getConnectionUrl(),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await container.stop();
    },
  };
}
