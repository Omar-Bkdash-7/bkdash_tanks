import { describe, it, expect } from 'vitest';
import { loadGatewayRuntimeConfig } from './gateway-runtime.config.js';

describe('loadGatewayRuntimeConfig (M1.8)', () => {
  it('parses nothing into the secure defaults', () => {
    const config = loadGatewayRuntimeConfig({});

    // Brokerless by default (bare boots are legitimate).
    expect(config.rabbitUrl).toBeUndefined();
    // Rule 4's upper bound: the revocation keys outlive any token.
    expect(config.accessTokenTtlSeconds).toBe(900);
    expect(config.rateLimit).toEqual({
      ipLimit: 120,
      userLimit: 60,
      windowSeconds: 60,
      otpLimit: 10,
      otpWindowSeconds: 60,
    });
  });

  it('parses the full environment, including the broker', () => {
    const config = loadGatewayRuntimeConfig({
      GATEWAY_RABBITMQ_URL: 'amqp://gateway:pw@rabbit:5672',
      GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '600',
      GATEWAY_RATE_LIMIT_IP: '200',
      GATEWAY_RATE_LIMIT_USER: '100',
      GATEWAY_RATE_LIMIT_WINDOW_SECONDS: '30',
      GATEWAY_RATE_LIMIT_OTP: '5',
      GATEWAY_RATE_LIMIT_OTP_WINDOW_SECONDS: '120',
    });

    expect(config.rabbitUrl).toBe('amqp://gateway:pw@rabbit:5672');
    expect(config.accessTokenTtlSeconds).toBe(600);
    expect(config.rateLimit).toEqual({
      ipLimit: 200,
      userLimit: 100,
      windowSeconds: 30,
      otpLimit: 5,
      otpWindowSeconds: 120,
    });
  });

  it('fails fast naming every offending variable', () => {
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RATE_LIMIT_IP: '-1' }),
    ).toThrow(/GATEWAY_RATE_LIMIT_IP/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_ACCESS_TOKEN_TTL_SECONDS: '3' }),
    ).toThrow(/GATEWAY_ACCESS_TOKEN_TTL_SECONDS/);
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RATE_LIMIT_WINDOW_SECONDS: 'huge' }),
    ).toThrow(/GATEWAY_RATE_LIMIT_WINDOW_SECONDS/);
    // An empty broker URL is garbage, not "absent".
    expect(() =>
      loadGatewayRuntimeConfig({ GATEWAY_RABBITMQ_URL: '   ' }),
    ).toThrow(/GATEWAY_RABBITMQ_URL/);
  });
});
