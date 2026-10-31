import { randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * The single event exchange all services publish to and consume from
 * (docs/design/12-events.md): type topic, durable.
 */
export const EVENTS_EXCHANGE = 'bkdash.events';

/**
 * Event naming rule of 12-events.md: `<producer>.<entity>.<action>.v<N>` in the
 * past tense, for example `sales.invoice.confirmed.v1`. The routing key IS the
 * full event name. The catalog also combines entity and action into one
 * kebab-case segment (`inventory.movements-applied.v1`), so the body after the
 * producer carries one to three kebab segments.
 */
export const eventNamePattern =
  /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_-]*){1,3}\.v([1-9]\d*)$/;

export interface ParsedEventName {
  producer: string;
  entity: string;
  /** The second body segment, when the catalog splits entity and action. */
  action?: string;
  version: number;
}

export function makeEventName(
  producer: string,
  entity: string,
  action?: string,
  version: number = 1,
): string {
  const body = action === undefined ? entity : `${entity}.${action}`;
  const name = `${producer}.${body}.v${version}`;
  if (!eventNamePattern.test(name)) {
    throw new Error(
      `makeEventName: "${name}" does not match the naming rule ` +
        `(<producer>.<entity>[.<action>].vN, lowercase kebab segments)`,
    );
  }
  return name;
}

/** Splits a full event name; `null` when it does not follow the naming rule. */
export function parseEventName(type: string): ParsedEventName | null {
  const match = eventNamePattern.exec(type);
  if (match === null) return null;
  const segments = type.split('.');
  return {
    producer: segments[0],
    entity: segments[1],
    action: segments.length > 3 ? segments[2] : undefined,
    version: Number(match[2]),
  };
}

/** Actor of an event (docs/design/12-events.md): `actor` (`userId`, `role`). */
export const eventActorSchema = z.object({
  userId: z.uuid().optional(),
  role: z.string().min(1).max(120).optional(),
});

/**
 * Event envelope of 12-events.md, validated with a zod schema so consumers can
 * validate the payload on receipt and producers fail fast on publish:
 * `id` (UUID v7), `type`, `version`, `occurredAt` (ISO timestamp),
 * `producer`, `correlationId`, `causationId?`, `actor` (`userId`, `role`),
 * `data`.
 */
export const eventEnvelopeSchema = z
  .object({
    id: z.uuid({ version: 'v7' }),
    type: z.string().regex(eventNamePattern),
    version: z.int().min(1),
    occurredAt: z.iso.datetime({ offset: true }),
    producer: z.string().min(1).max(80),
    correlationId: z.string().min(1).max(128),
    causationId: z.uuid().optional(),
    actor: eventActorSchema,
    data: z.record(z.string(), z.unknown()),
  })
  // Cross-field invariants (additive-field versioning of 12-events.md).
  .refine((envelope) => envelope.type.endsWith(`.v${envelope.version}`), {
    error: 'the .v<N> suffix of "type" must equal the "version" field',
  })
  .refine((envelope) => envelope.type.startsWith(`${envelope.producer}.`), {
    error: '"producer" must be the first segment of "type"',
  });

export type EventEnvelope = z.output<typeof eventEnvelopeSchema>;
export type EventEnvelopeInput = z.input<typeof eventEnvelopeSchema>;
export type EventActor = z.output<typeof eventActorSchema>;

/**
 * Validates and narrows an unknown value into an {@link EventEnvelope}; throws
 * a `ZodError` when it is not a valid envelope. Consumers validate the payload
 * on receipt (12-events.md): invalid JSON or an invalid envelope goes straight
 * to the DLQ rather than being retried.
 */
export function parseEventEnvelope(value: unknown): EventEnvelope {
  return eventEnvelopeSchema.parse(value);
}

/** Type guard counterpart of {@link parseEventEnvelope}. */
export function isEventEnvelope(value: unknown): value is EventEnvelope {
  return eventEnvelopeSchema.safeParse(value).success;
}

/** Builds a named event envelope (id minted with {@link newEventId}). */
export function makeEventEnvelope(
  input: Omit<EventEnvelopeInput, 'id'> & { id?: string },
): EventEnvelope {
  return { id: newEventId(), ...input } as EventEnvelope;
}

/** Largest value a 48-bit big-endian Unix milliseconds field can hold. */
const MAX_UNIX_MS_48 = (1n << 48n) - 1n;

/**
 * Mints a UUID **v7** (RFC 9562): 48-bit big-endian Unix millisecond timestamp
 * + 12-bit rand_a + 62-bit rand_b, with version and variant bits set. Event
 * ids are v7 so their leading bits sort by time (friendly to indexes and to
 * human inspection); `crypto.randomUUID()` only emits v4.
 */
export function newEventId(now: Date = new Date()): string {
  const bytes = randomBytes(16);
  const ms = Math.min(now.getTime(), Number(MAX_UNIX_MS_48));
  bytes.writeUIntBE(ms, 0, 6);
  bytes[6] = 0x70 | (bytes[6] & 0x0f); // version 7 in the high nibble
  bytes[8] = 0x80 | (bytes[8] & 0x3f); // RFC-4122 variant `10xxxxxx`
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
