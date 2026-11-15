/**
 * The OpenAPI building blocks of the identity surface (docs/tasks/m1.md
 * M1.9: "Full OpenAPI with examples"). The request bodies are validated by
 * zod — no class DTOs exist — so each schema and its example is written once
 * here and attached with `@ApiBody`/`@ApiResponse`. The examples are exactly
 * the ones `apps/gateway/test/identity.e2e-spec.ts` walks, so the published
 * contract and the verified flow cannot drift.
 */

/** The shared error envelope every failure answers (docs/design/16-libs.md). */
export const ERROR_ENVELOPE_SCHEMA = {
  type: 'object',
  required: ['code', 'message', 'correlationId'],
  properties: {
    code: { type: 'string', example: 'UNAUTHORIZED' },
    message: { type: 'string', example: 'Invalid or expired access token' },
    details: {
      type: 'object',
      additionalProperties: true,
      example: { reason: 'invalid', attemptsLeft: 4 },
    },
    correlationId: { type: 'string', example: '018f0000-0000-7cc2-9d3e-00000000c001' },
  },
};

/** A documented failure status with the envelope schema. */
export function errorResponse(description: string) {
  return { description, schema: ERROR_ENVELOPE_SCHEMA };
}

/** The constant `{ ok: true }` answer of the request/logout routes. */
export const OK_SCHEMA = {
  type: 'object',
  required: ['ok'],
  properties: { ok: { type: 'boolean', enum: [true], example: true } },
};

/** The access + refresh pair every successful login or rotation answers. */
export const TOKENS_SCHEMA = {
  type: 'object',
  required: ['accessToken', 'refreshToken', 'tokenType', 'expiresInSeconds'],
  properties: {
    accessToken: { type: 'string', example: 'eyJhbGciOiJSUzI1NiIsImtpZCI6...' },
    refreshToken: { type: 'string', example: 'eyJhbGciOiJSUzI1NiIsImtpZCI6...' },
    tokenType: { type: 'string', enum: ['Bearer'], example: 'Bearer' },
    expiresInSeconds: { type: 'integer', example: 900 },
  },
};

/** `GET /v1/auth/me` — the verified claims, nothing re-read. */
export const ME_SCHEMA = {
  type: 'object',
  required: ['sub', 'role', 'permissions', 'sid'],
  properties: {
    sub: { type: 'string', format: 'uuid' },
    role: { type: 'string', enum: ['ADMIN', 'STAFF', 'CUSTOMER'] },
    permissions: { type: 'array', items: { type: 'string' }, example: [] },
    sid: { type: 'string', format: 'uuid' },
  },
};

/** One listed user; `permissions` is the EFFECTIVE set (empty for ADMIN). */
export const USER_SUMMARY_SCHEMA = {
  type: 'object',
  required: ['id', 'email', 'phone', 'fullName', 'role', 'status', 'locale', 'permissions'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    email: { type: 'string', format: 'email' },
    phone: { type: 'string', example: '+9647701112223' },
    fullName: { type: 'string' },
    role: { type: 'string', enum: ['ADMIN', 'STAFF', 'CUSTOMER'] },
    status: { type: 'string', enum: ['PENDING', 'ACTIVE', 'SUSPENDED'] },
    locale: { type: 'string', enum: ['ar', 'en'] },
    permissions: { type: 'array', items: { type: 'string' } },
  },
};

export const REGISTER_BODY = {
  schema: {
    type: 'object',
    required: ['email', 'phone', 'fullName'],
    additionalProperties: false,
    properties: {
      email: { type: 'string', format: 'email', maxLength: 254 },
      phone: { type: 'string', example: '+9647701112223', description: 'E.164' },
      fullName: { type: 'string', maxLength: 120 },
      locale: { type: 'string', enum: ['ar', 'en'] },
    },
  },
  examples: {
    customer: {
      summary: 'Self-registration (always a CUSTOMER, PENDING until the first OTP)',
      value: {
        email: 'new.customer@example.com',
        phone: '+9647701112223',
        fullName: 'New Customer',
        locale: 'en',
      },
    },
  },
};

export const OTP_REQUEST_BODY = {
  schema: {
    type: 'object',
    required: ['email'],
    additionalProperties: false,
    properties: { email: { type: 'string', format: 'email', maxLength: 254 } },
  },
  examples: {
    login: { summary: 'Request a login code', value: { email: 'new.customer@example.com' } },
  },
};

export const OTP_VERIFY_BODY = {
  schema: {
    type: 'object',
    required: ['email', 'code'],
    additionalProperties: false,
    properties: {
      email: { type: 'string', format: 'email', maxLength: 254 },
      code: { type: 'string', pattern: '^\\d{4,10}$', example: '123456' },
    },
  },
  examples: {
    login: {
      summary: 'Verify the code delivered by email',
      value: { email: 'new.customer@example.com', code: '483920' },
    },
  },
};

export const REFRESH_BODY = {
  schema: {
    type: 'object',
    required: ['refreshToken'],
    additionalProperties: false,
    properties: {
      refreshToken: {
        type: 'string',
        minLength: 20,
        maxLength: 2000,
        description: 'The refresh token as issued; the server stores only its SHA-256',
      },
    },
  },
  examples: {
    rotate: { summary: 'Rotate the session', value: { refreshToken: 'eyJhbGciOiJSUzI1NiIsImtpZCI6...' } },
  },
};

export const LOGOUT_BODY = {
  schema: {
    type: 'object',
    required: ['refreshToken'],
    additionalProperties: false,
    properties: {
      refreshToken: { type: 'string', minLength: 20, maxLength: 2000 },
    },
  },
  examples: {
    logout: { summary: 'Revoke the session family', value: { refreshToken: 'eyJhbGciOiJSUzI1NiIsImtpZCI6...' } },
  },
};

export const CREATE_USER_BODY = {
  schema: {
    type: 'object',
    required: ['email', 'phone', 'fullName'],
    additionalProperties: false,
    properties: {
      email: { type: 'string', format: 'email', maxLength: 254 },
      phone: { type: 'string', example: '+9647701112223', description: 'E.164' },
      fullName: { type: 'string', maxLength: 120 },
      role: { type: 'string', enum: ['ADMIN', 'STAFF'], default: 'STAFF' },
      locale: { type: 'string', enum: ['ar', 'en'] },
      permissions: {
        type: 'array',
        maxItems: 30,
        items: { type: 'string', example: 'sales:read' },
        description: 'STAFF only; ADMIN holds the whole catalog implicitly',
      },
    },
  },
  examples: {
    staff: {
      summary: 'Invite a STAFF member with two permissions',
      value: {
        email: 'new.staff@example.com',
        phone: '+9647701112224',
        fullName: 'New Staff Member',
        role: 'STAFF',
        locale: 'en',
        permissions: ['sales:read', 'inventory:read'],
      },
    },
  },
};

export const SET_PERMISSIONS_BODY = {
  schema: {
    type: 'object',
    required: ['permissions'],
    additionalProperties: false,
    properties: {
      permissions: {
        type: 'array',
        maxItems: 30,
        items: { type: 'string', example: 'sales:read' },
        description: 'FULL replacement; an empty array revokes everything',
      },
    },
  },
  examples: {
    replace: {
      summary: 'Replace the permission set',
      value: { permissions: ['sales:read', 'sales:write'] },
    },
  },
};

export const SET_STATUS_BODY = {
  schema: {
    type: 'object',
    required: ['status'],
    additionalProperties: false,
    properties: { status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'] } },
  },
  examples: {
    suspend: { summary: 'Suspend (revokes every live session)', value: { status: 'SUSPENDED' } },
    activate: { summary: 'Reactivate a suspended account', value: { status: 'ACTIVE' } },
  },
};
