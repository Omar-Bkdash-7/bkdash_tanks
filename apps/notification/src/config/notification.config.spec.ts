import { describe, it, expect } from 'vitest';
import { loadNotificationConfig } from './notification.config.js';

const valid = {
  NOTIFICATION_DATABASE_URL:
    'postgresql://bkdash_notification_user:pw@localhost:5434/bkdash_notification',
  NOTIFICATION_SMTP_HOST: 'localhost',
  NOTIFICATION_SMTP_PORT: '1025',
  NOTIFICATION_SMTP_FROM: 'no-reply@bkdash.local',
  NOTIFICATION_RABBITMQ_URL: 'amqp://admin:pw@localhost:5672',
};

describe('loadNotificationConfig', () => {
  it('parses the validated environment into the four app-facing fields', () => {
    const config = loadNotificationConfig(valid);

    expect(config.databaseUrl).toContain('bkdash_notification');
    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
    expect(config.rabbitUrl).toContain('amqp://');
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('applies the Mailpit defaults for SMTP', () => {
    const config = loadNotificationConfig({
      NOTIFICATION_DATABASE_URL: valid.NOTIFICATION_DATABASE_URL,
      NOTIFICATION_RABBITMQ_URL: valid.NOTIFICATION_RABBITMQ_URL,
    });

    expect(config.smtpHost).toBe('localhost');
    expect(config.smtpPort).toBe(1025);
    expect(config.smtpFrom).toBe('no-reply@bkdash.local');
  });

  it('accepts both postgres:// and postgresql:// schemes for the database URL', () => {
    const config = loadNotificationConfig({
      NOTIFICATION_DATABASE_URL: 'postgres://bkdash_notification_user:pw@localhost:5434/bkdash_notification',
      NOTIFICATION_RABBITMQ_URL: valid.NOTIFICATION_RABBITMQ_URL,
    });
    expect(config.databaseUrl).toContain('bkdash_notification');
  });

  it('fails fast listing every offending variable at once', () => {
    expect(() =>
      loadNotificationConfig({
        NOTIFICATION_DATABASE_URL: 'mysql://nope',
        NOTIFICATION_SMTP_PORT: '99999',
        NOTIFICATION_SMTP_FROM: 'nope',
        NOTIFICATION_RABBITMQ_URL: undefined,
      }),
    ).toThrow(/Invalid notification environment/);
  });

  it('requires the broker URL — the OTP command has nowhere to arrive', () => {
    const { NOTIFICATION_RABBITMQ_URL: _dropped, ...noBroker } = valid;
    expect(() => loadNotificationConfig(noBroker)).toThrow(
      /NOTIFICATION_RABBITMQ_URL/,
    );
  });
});
