import { describe, it, expect, vi } from 'vitest';
import { AUTH_SESSION_REVOKED_EVENT } from '@bkdash/contracts';
import type { EventEnvelope } from '@bkdash/contracts';
import {
  SessionRevocationConsumer,
} from './session-revocation.consumer.js';
import type { SessionRevocationStore } from './revocation.store.js';

/**
 * The `auth.session.revoked` consumer against a fake store: BOTH envelope
 * shapes map to the right key family, foreign events are acked without
 * action, and a bad payload throws (the base class routes that to the DLQ).
 */

const SID = '018f0000-0000-7cc2-9d3e-000000000001';
const USER = '018f0000-0000-7cc2-9d3e-000000000002';

/** Exposes the protected handler (the base class owns the amqp plumbing). */
class TestConsumer extends SessionRevocationConsumer {
  apply(envelope: EventEnvelope): Promise<void> {
    return this.handleEnvelope(envelope);
  }
}

function envelopeOf(type: string, data: unknown): EventEnvelope {
  return {
    id: '018f0000-0000-7cc2-9d3e-000000000009',
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: 'auth',
    correlationId: 'corr-1',
    actor: { role: 'ADMIN' },
    data: data as Record<string, unknown>,
  } as EventEnvelope;
}

function fakeChannel(): unknown {
  return { prefetch: vi.fn(), consume: vi.fn(), ack: vi.fn() };
}

describe('SessionRevocationConsumer (M1.8)', () => {
  it('the {sid} shape writes the sid key for the access-token lifetime (+buffer)', async () => {
    const store: SessionRevocationStore = {
      revokeSid: vi.fn(),
      revokeUser: vi.fn(),
      isRevoked: vi.fn(async () => false),
    };
    const consumer = new TestConsumer(
      fakeChannel() as never,
      store,
      900,
      undefined,
    );

    await consumer.apply(
      envelopeOf(AUTH_SESSION_REVOKED_EVENT, { sid: SID }),
    );

    expect(store.revokeSid).toHaveBeenCalledWith(SID, 960_000);
    expect(store.revokeUser).not.toHaveBeenCalled();
  });

  it('the {userId} shape (suspension) writes the user key', async () => {
    const store: SessionRevocationStore = {
      revokeSid: vi.fn(),
      revokeUser: vi.fn(),
      isRevoked: vi.fn(async () => false),
    };
    const consumer = new TestConsumer(
      fakeChannel() as never,
      store,
      600,
      undefined,
    );

    await consumer.apply(
      envelopeOf(AUTH_SESSION_REVOKED_EVENT, { userId: USER }),
    );

    expect(store.revokeUser).toHaveBeenCalledWith(USER, 660_000);
    expect(store.revokeSid).not.toHaveBeenCalled();
  });

  it('a foreign event is acked WITHOUT action (a topology mistake, not a retry)', async () => {
    const store: SessionRevocationStore = {
      revokeSid: vi.fn(),
      revokeUser: vi.fn(),
      isRevoked: vi.fn(async () => false),
    };
    const consumer = new TestConsumer(
      fakeChannel() as never,
      store,
      900,
      undefined,
    );

    await consumer.apply(
      envelopeOf('auth.user.created.v1', { userId: USER, email: 'x@y.z' }),
    );

    expect(store.revokeSid).not.toHaveBeenCalled();
    expect(store.revokeUser).not.toHaveBeenCalled();
  });

  it('a payload outside the closed union throws (the base class DLQs it)', async () => {
    const store: SessionRevocationStore = {
      revokeSid: vi.fn(),
      revokeUser: vi.fn(),
      isRevoked: vi.fn(async () => false),
    };
    const consumer = new TestConsumer(
      fakeChannel() as never,
      store,
      900,
      undefined,
    );

    await expect(
      consumer.apply(envelopeOf(AUTH_SESSION_REVOKED_EVENT, { both: true })),
    ).rejects.toThrow();
  });
});
