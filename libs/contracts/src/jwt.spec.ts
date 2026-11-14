import { describe, it, expect } from 'vitest';
import { ALL_PERMISSIONS } from '@bkdash/common';
import {
  accessTokenClaimsSchema,
  parseAccessTokenClaims,
} from './jwt.js';

const SUB = '018f0000-0000-7cc2-9d3e-000000000001';
const SID = '018f0000-0000-7cc2-9d3e-000000000002';

/** The claim payload auth mints for an ADMIN: the whole catalog. */
const ADMIN_PAYLOAD = {
  sub: SUB,
  role: 'ADMIN',
  permissions: [...ALL_PERMISSIONS],
  sid: SID,
} as const;

describe('access-token claims (auth ↔ gateway contract, M1.7)', () => {
  it('accepts the ADMIN claim: sub, role, the whole catalog and the sid', () => {
    const claims = accessTokenClaimsSchema.parse(ADMIN_PAYLOAD);
    expect(claims).toEqual(ADMIN_PAYLOAD);
  });

  it('accepts a CUSTOMER claim with the empty permission set', () => {
    const claims = accessTokenClaimsSchema.parse({
      sub: SUB,
      role: 'CUSTOMER',
      permissions: [],
      sid: SID,
    });
    expect(claims.permissions).toEqual([]);
  });

  it('rejects claims outside the design (rule 4): unknown fields, bad shapes', () => {
    // .strict(): the claims carry EXACTLY sub/role/permissions/sid — the
    // JWT envelope (iss/iat/exp) is the library's business, not ours.
    expect(
      accessTokenClaimsSchema.safeParse({ ...ADMIN_PAYLOAD, iss: 'x' })
        .success,
    ).toBe(false);
    expect(
      accessTokenClaimsSchema.safeParse({
        ...ADMIN_PAYLOAD,
        role: 'SUPERUSER',
      }).success,
    ).toBe(false);
    expect(
      accessTokenClaimsSchema.safeParse({
        ...ADMIN_PAYLOAD,
        permissions: ['sales:read', 'Sales:read'],
      }).success,
    ).toBe(false);
    expect(
      accessTokenClaimsSchema.safeParse({ ...ADMIN_PAYLOAD, sid: undefined })
        .success,
    ).toBe(false);
  });

  it('parseAccessTokenClaims picks the four claims from a raw JWT payload', () => {
    // What a verifier sees: the claims PLUS the JWT envelope fields.
    const raw = {
      ...ADMIN_PAYLOAD,
      iss: 'bkdash-auth',
      iat: 1_700_000_000,
      exp: 1_700_000_900,
    };
    const claims = parseAccessTokenClaims(raw);
    expect(claims).toEqual(ADMIN_PAYLOAD);

    // A payload with a missing claim fails — a token minted by something
    // other than auth must not pass the gateway guard.
    expect(() => parseAccessTokenClaims({ ...raw, sid: undefined })).toThrow();
  });
});
