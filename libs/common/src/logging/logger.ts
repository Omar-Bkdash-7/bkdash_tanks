import pino, { type Logger, type DestinationStream } from 'pino';
import { getCorrelationId } from '../correlation.js';

/**
 * Field names that must never reach a log line at any nesting depth
 * (docs/design/16-libs.md): otp, authorization, token, password, hash, secret.
 */
export const REDACTED_KEYS = [
  'otp',
  'authorization',
  'token',
  'password',
  'hash',
  'secret',
] as const;

export type RedactedKey = (typeof REDACTED_KEYS)[number];

export const REDACTED = '[REDACTED]';

const REDACTED_SET = new Set<string>(REDACTED_KEYS);

/** Case-insensitive match so `Authorization`/`Secret` never leak either. */
function isRedactedKey(key: string): boolean {
  return REDACTED_SET.has(key.toLowerCase());
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = isRedactedKey(key) ? REDACTED : redactValue(child);
    }
    return out;
  }
  return value;
}

/**
 * Serializes a log object after recursively replacing every redacted key, at
 * any nesting depth.
 */
export function redactingStringify(value: unknown): string {
  return JSON.stringify(redactValue(value), null, 2);
}
export interface CreateLoggerOptions {
  level?: string;
  base?: Record<string, unknown>;
  destination?: DestinationStream;
}

/**
 * Creates the process-wide pino logger. Every log line automatically carries
 * the correlationId from the surrounding AsyncLocalStorage scope (mixin).
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level: options.level ?? 'info',
    ...(options.base ? { base: options.base } : {}),
    mixin: () => {
      const correlationId = getCorrelationId();
      return correlationId ? { correlationId } : {};
    },
    // Applied to the final log object: censors sensitive keys at any depth
    // before pino's standard serialization.
    formatters: {
      log: (record) =>
        redactValue(record) as Record<string, unknown>,
    },
  };
  // In pino the stream is the second positional argument, never an options key.
  return pino(pinoOptions, options.destination);
}
