import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';

/**
 * Pinned by tag — the steering rules forbid `latest` image tags.
 */
export const DEFAULT_POSTGRES_IMAGE = 'postgres:18-alpine';

export interface StartPostgresOptions {
  image?: string;
  user?: string;
  password?: string;
  database?: string;
}

export interface StartedPostgres {
  container: StartedPostgreSqlContainer;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** Ready-to-use `postgres://` connection URL. */
  url: string;
  stop(): Promise<void>;
}

const defaults: Required<StartPostgresOptions> = {
  image: DEFAULT_POSTGRES_IMAGE,
  user: 'bkdash_test',
  password: 'bkdash_test',
  database: 'bkdash_test',
};

/**
 * Starts an ephemeral PostgreSQL container for integration tests. Callers own
 * the lifecycle and must call `stop()` (e.g. in `afterAll`); `stop()` is
 * idempotent.
 */
export async function startPostgres(
  options: StartPostgresOptions = {},
): Promise<StartedPostgres> {
  const { image, user, password, database } = { ...defaults, ...options };

  const container = await new PostgreSqlContainer(image)
    .withUsername(user)
    .withPassword(password)
    .withDatabase(database)
    .start();

  let stopped = false;
  return {
    container,
    host: container.getHost(),
    port: container.getPort(),
    user: container.getUsername(),
    password: container.getPassword(),
    database: container.getDatabase(),
    url: container.getConnectionUri(),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await container.stop();
    },
  };
}
