import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const validEnv = {
  PORT: '8080',
  LOG_LEVEL: 'debug',
  BASE_CURRENCY: 'SYP',
  SECONDARY_CURRENCY: 'USD',
  FACTORY_TIMEZONE: 'Asia/Damascus',
} satisfies Record<string, string>;

describe('loadConfig (schema-validated, fail fast)', () => {
  it('accepts a valid environment and maps to a frozen AppConfig', () => {
    const config = loadConfig(validEnv);
    expect(config).toEqual({
      port: 8080,
      logLevel: 'debug',
      baseCurrency: 'SYP',
      secondaryCurrency: 'USD',
      factoryTimezone: 'Asia/Damascus',
      payrollOvertimeCoefficient: 1.5,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('rejects a missing BASE_CURRENCY', () => {
    const { BASE_CURRENCY: _omitted, ...rest } = validEnv;
    expect(() => loadConfig(rest)).toThrow(/BASE_CURRENCY/);
  });

  it('rejects impossible values and lists every offending variable', () => {
    expect(() =>
      loadConfig({
        ...validEnv,
        PORT: 'not-a-port',
        FACTORY_TIMEZONE: 'Not/AZone',
        SECONDARY_CURRENCY: 'EURO',
      }),
    ).toThrow(/PORT/);
    try {
      loadConfig({
        ...validEnv,
        FACTORY_TIMEZONE: 'Not/AZone',
        SECONDARY_CURRENCY: 'EURO',
      });
      expect.unreachable('expected boot to fail');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/FACTORY_TIMEZONE/);
      expect(message).toMatch(/SECONDARY_CURRENCY/);
    }
  });

  it('rejects a 4-letter currency code', () => {
    expect(() =>
      loadConfig({ ...validEnv, BASE_CURRENCY: 'SYPD' }),
    ).toThrow(/3-letter ISO 4217/);
  });

  it('normalizes lowercase currency codes to uppercase', () => {
    const config = loadConfig({ ...validEnv, BASE_CURRENCY: 'syp' });
    expect(config.baseCurrency).toBe('SYP');
  });

  it('rejects identical BASE_CURRENCY and SECONDARY_CURRENCY', () => {
    expect(() =>
      loadConfig({ ...validEnv, SECONDARY_CURRENCY: 'SYP' }),
    ).toThrow(/must differ/);
  });

  it('rejects an unknown IANA time zone', () => {
    expect(() =>
      loadConfig({ ...validEnv, FACTORY_TIMEZONE: 'Factory/Nowhere' }),
    ).toThrow(/** throw aggregated message */ /FACTORY_TIMEZONE/);
  });

  it('coerces PORT from a string and defaults missing optional values', () => {
    const config = loadConfig({
      BASE_CURRENCY: 'SYP',
      SECONDARY_CURRENCY: 'USD',
      FACTORY_TIMEZONE: 'UTC',
    });
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe('info');
    expect(config.factoryTimezone).toBe('UTC');
    expect(config.payrollOvertimeCoefficient).toBe(1.5);
  });

  it('rejects a non-integer PORT', () => {
    expect(() => loadConfig({ ...validEnv, PORT: '3000.5' })).toThrow(/PORT/);
  });

  it('ignores unrelated environment variables', () => {
    const config = loadConfig({
      ...validEnv,
      SOME_RANDOM: 'value',
    });
    expect(config.baseCurrency).toBe('SYP');
  });
});
