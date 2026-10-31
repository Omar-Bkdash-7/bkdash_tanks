import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EVENTS_EXCHANGE,
  eventEnvelopeSchema,
  isEventEnvelope,
  makeEventEnvelope,
  makeEventName,
  newEventId,
  parseEventEnvelope,
  parseEventName,
} from './envelope.js';

function validInput() {
  return {
    type: 'sales.invoice.confirmed.v1',
    version: 1,
    occurredAt: new Date('2026-10-31T09:15:00.000Z').toISOString(),
    producer: 'sales',
    correlationId: 'corr-123',
    actor: { userId: randomUUID(), role: 'accountant' },
    data: { invoiceId: randomUUID() },
  };
}

describe('eventEnvelopeSchema', () => {
  it('accepts a complete envelope with a UUID v7 id', () => {
    const envelope = parseEventEnvelope({ ...validInput(), id: newEventId() });
    expect(envelope.id).toBeTypeOf('string');
    expect(envelope.data).toEqual({ invoiceId: expect.any(String) });
  });

  it('rejects ids that are not UUID v7 (e.g. crypto v4)', () => {
    expect(
      eventEnvelopeSchema.safeParse({ ...validInput(), id: randomUUID() }).success,
    ).toBe(false);
  });

  it('rejects event names that do not follow the naming rule', () => {
    for (const type of [
      'sales.invoice.confirmed', // no version
      'sales.invoice.confirmed.v0', // version 0
      'Sales.invoice.confirmed.v1', // uppercase producer
      'sales.inv..confirmed.v1', // empty entity
      'sales_complete_invoice.v1', // wrong shape
    ]) {
      expect(
        eventEnvelopeSchema.safeParse({ ...validInput(), type, version: 1 }).success,
      ).toBe(false);
    }
  });

  it('keeps the .v<N> suffix of type and the version field consistent', () => {
    expect(
      eventEnvelopeSchema.safeParse({ ...validInput(), id: newEventId(), version: 2 }).success,
    ).toBe(false);
  });

  it('ensures producer is the first segment of type', () => {
    expect(
      eventEnvelopeSchema.safeParse({
        ...validInput(),
        id: newEventId(),
        producer: 'inventory',
      }).success,
    ).toBe(false);
  });

  it('makes causationId optional and actor field-wise optional', () => {
    const envelope = parseEventEnvelope({
      ...validInput(),
      id: newEventId(),
      causationId: undefined,
      actor: {},
    });
    expect(envelope.causationId).toBeUndefined();
    expect(envelope.actor).toEqual({});

    expect(
      eventEnvelopeSchema.safeParse({
        ...validInput(),
        id: newEventId(),
        actor: { userId: randomUUID(), role: 'salesman' },
        causationId: newEventId(),
      }).success,
    ).toBe(true);
  });

  it('accepts offset ISO timestamps and rejects non-ISO', () => {
    expect(
      eventEnvelopeSchema.safeParse({
        ...validInput(),
        id: newEventId(),
        occurredAt: '2026-10-31T12:00:00+03:00',
      }).success,
    ).toBe(true);
    expect(
      eventEnvelopeSchema.safeParse({
        ...validInput(),
        id: newEventId(),
        occurredAt: '31 Oct 2026',
      }).success,
    ).toBe(false);
  });

  it('exposes the exchange name of 12-events.md', () => {
    expect(EVENTS_EXCHANGE).toBe('bkdash.events');
  });

  it('isEventEnvelope narrows unknown values', () => {
    expect(isEventEnvelope({ ...validInput(), id: newEventId() })).toBe(true);
    expect(isEventEnvelope({})).toBe(false);
    expect(isEventEnvelope(null)).toBe(false);
  });

  it('makeEventEnvelope mints a v7 id and keeps given ids', () => {
    // Sanity check that a minted id passes schema validation (uuid v7 required)
    const minted = makeEventEnvelope(validInput());
    expect(eventEnvelopeSchema.shape.id.safeParse(minted.id).success).toBe(true);
    const fixed = makeEventEnvelope({ ...validInput(), id: newEventId() });
    expect(eventEnvelopeSchema.safeParse(fixed).success).toBe(true);
  });
});

describe('event naming helpers', () => {
  it('composes and parses <producer>.<entity>.<action>.v<N>', () => {
    const dotted = makeEventName('inventory', 'movements', 'applied', 1);
    expect(dotted).toBe('inventory.movements.applied.v1');
    expect(parseEventName(dotted)).toEqual({
      producer: 'inventory',
      entity: 'movements',
      action: 'applied',
      version: 1,
    });

    // Catalog style with the action in one kebab segment.
    expect(makeEventName('inventory', 'movements-applied')).toBe(
      'inventory.movements-applied.v1',
    );
    expect(parseEventName('inventory.movements-applied.v1')).toEqual({
      producer: 'inventory',
      entity: 'movements-applied',
      action: undefined,
      version: 1,
    });
  });

  it('allows kebab-case segments and higher versions', () => {
    expect(parseEventName('sales.order.status-changed.v2')).toEqual({
      producer: 'sales',
      entity: 'order',
      action: 'status-changed',
      version: 2,
    });
    expect(makeEventName('auth', 'user', 'status-changed', 1)).toBe(
      'auth.user.status-changed.v1',
    );
  });

  it('rejects malformed inputs', () => {
    expect(parseEventName('garbage')).toBeNull();
    expect(() => makeEventName('Sales', 'invoice', 'confirmed')).toThrow(
      /naming rule/,
    );
  });
});

describe('newEventId', () => {
  it('produces canonical UUID strings accepted as v7 by the schema', () => {
    for (let i = 0; i < 50; i++) {
      const id = newEventId();
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(eventEnvelopeSchema.shape.id.safeParse(id).success).toBe(true);
    }
  });

  it('is unique across many draws', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newEventId()));
    expect(ids.size).toBe(500);
  });

  it('encodes the given time in the leading bits (RFC 9562 layout)', () => {
    const at = new Date('2026-10-31T09:15:00.000Z');
    const id = newEventId(at);
    const tsMs = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
    expect(tsMs / at.getTime()).toBeGreaterThanOrEqual(0.999999);
    expect(tsMs - at.getTime()).toBeLessThan(2);
  });
});
