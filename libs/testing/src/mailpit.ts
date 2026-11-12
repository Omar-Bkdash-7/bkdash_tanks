import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';

/**
 * Pinned by tag — the steering rules forbid `latest` image tags (the compose
 * stack gets the same pin). v1.33.1 is the current release (2026-11).
 */
export const DEFAULT_MAILPIT_IMAGE = 'axllent/mailpit:v1.33.1';

export interface StartedMailpit {
  container: StartedTestContainer;
  host: string;
  /** SMTP port (container 1025 mapped to a random host port). */
  smtpPort: number;
  /** HTTP UI + REST API port (container 8025 mapped). */
  apiPort: number;
  /** Ready-to-use base URL of the REST API. */
  apiUrl: string;
  stop(): Promise<void>;
}

/**
 * Starts an ephemeral Mailpit container for integration tests: an SMTP
 * catcher with a REST API, standing in for the "Mailpit locally" mail
 * target of docs/design/11-notification.md. Callers own the lifecycle and
 * must call `stop()` (e.g. in `afterAll`); `stop()` is idempotent.
 */
export async function startMailpit(
  options: { image?: string } = {},
): Promise<StartedMailpit> {
  const container = await new GenericContainer(
    options.image ?? DEFAULT_MAILPIT_IMAGE,
  )
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();

  const host = container.getHost();
  const smtpPort = container.getMappedPort(1025);
  const apiPort = container.getMappedPort(8025);
  return {
    container,
    host,
    smtpPort,
    apiPort,
    apiUrl: `http://${host}:${apiPort}`,
    stop: async () => {
      await container.stop().catch(() => undefined);
    },
  };
}
