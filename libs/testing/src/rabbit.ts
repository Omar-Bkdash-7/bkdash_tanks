import {
  RabbitMQContainer,
  type StartedRabbitMQContainer,
} from '@testcontainers/rabbitmq';

/**
 * Pinned by tag — the steering rules forbid `latest` image tags. Same series
 * as deploy/compose (RabbitMQ 4.3 with the management plugin).
 */
export const DEFAULT_RABBIT_MQ_IMAGE = 'rabbitmq:4.3-management-alpine';

export interface StartRabbitMqOptions {
  image?: string;
  username?: string;
  password?: string;
}

export interface StartedRabbitMq {
  container: StartedRabbitMQContainer;
  host: string;
  /** AMQP port (5672 mapped to a random host port). */
  port: number;
  username: string;
  password: string;
  /** Ready-to-use `amqp://` connection URL. */
  url: string;
  stop(): Promise<void>;
}

/**
 * Starts an ephemeral RabbitMQ container for integration tests. The default
 * user is non-guest because RabbitMQ forbids `guest` over the mapped host
 * port (loopback users restriction). Callers own the lifecycle and must call
 * `stop()` (e.g. in `afterAll`); `stop()` is idempotent.
 */
export async function startRabbitMq(
  options: StartRabbitMqOptions = {},
): Promise<StartedRabbitMq> {
  const {
    image = DEFAULT_RABBIT_MQ_IMAGE,
    username = 'bkdash_test',
    password = 'bkdash_test',
  } = options;

  const container = await new RabbitMQContainer(image)
    .withEnvironment({
      RABBITMQ_DEFAULT_USER: username,
      RABBITMQ_DEFAULT_PASS: password,
    })
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(5672);
  const url = `amqp://${encodeURIComponent(username)}:${encodeURIComponent(
    password,
  )}@${host}:${port}/`;

  let stopped = false;
  return {
    container,
    host,
    port,
    username,
    password,
    url,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await container.stop();
    },
  };
}
