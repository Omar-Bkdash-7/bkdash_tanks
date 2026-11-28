import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import type {
  AccessTokenClaims,
  AuthUserSummary,
} from '@bkdash/contracts';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Roles } from '../auth/roles.decorator.js';
import { AUTH_RPC } from '../tokens.js';
import type { AuthRpcPort } from './auth-rpc.port.js';
import { actorOf, requestContext } from './identity.request-context.js';
import {
  CREATE_USER_BODY,
  SET_PERMISSIONS_BODY,
  SET_STATUS_BODY,
  USER_SUMMARY_SCHEMA,
  errorResponse,
} from './identity.openapi.js';
import {
  createUserBodySchema,
  listUsersQuerySchema,
  setPermissionsBodySchema,
  setStatusBodySchema,
  userIdParamSchema,
  type CreateUserBody,
  type ListUsersQuery,
  type SetPermissionsBody,
  type SetStatusBody,
} from './identity.schemas.js';

/** The paged admin view (the RPC `ok` discriminator is transport, not REST). */
interface UsersPage {
  users: AuthUserSummary[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * The ADMIN user-management proxies (docs/tasks/m1.md M1.9: "plus
 * user-management routes for ADMIN"; docs/design/04-auth.md `users`,
 * `user_permissions`, `auth_events`).
 *
 * Two independent ADMIN checks, on purpose: the gateway refuses a token
 * without the ADMIN role (`@Roles('ADMIN')`, 403 before any broker call),
 * and auth re-verifies the actor from its OWN database because the broker is
 * not a trust boundary (M1.6). The actor of every message is the verified
 * token's `sub` — never a body field, which is why the REST bodies omit it.
 *
 * The typed reasons map one-to-one onto HTTP: `forbidden` → 403,
 * `not_found` → 404, and the two refusals of a well-formed request →
 * 409 (`not_staff`: permissions only exist for STAFF; `pending_activation`:
 * rule 6 reserves activation to the first successful OTP).
 */
@ApiTags('users')
@ApiBearerAuth('authAccessToken')
@Roles('ADMIN')
@Controller('users')
export class UsersController {
  constructor(@Inject(AUTH_RPC) private readonly auth: AuthRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a STAFF or ADMIN account (ADMIN only)',
    description:
      'The account starts PENDING; the invitation event auth.user.created carries ' +
      'the acceptance email. Duplicates answer 409 with the field.',
  })
  @ApiBody(CREATE_USER_BODY)
  @ApiResponse({
    status: 201,
    description: 'The created user id',
    schema: {
      type: 'object',
      required: ['userId'],
      properties: { userId: { type: 'string', format: 'uuid' } },
      example: { userId: '018f0000-0000-7cc2-9d3e-0000000000e1' },
    },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  @ApiResponse({ status: 401, ...errorResponse('Missing, invalid or revoked access token') })
  @ApiResponse({ status: 403, ...errorResponse('The caller is not an ACTIVE ADMIN') })
  @ApiResponse({ status: 409, ...errorResponse('Email or phone already registered') })
  async create(
    @Body(new ZodValidationPipe(createUserBodySchema)) body: CreateUserBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Req() request: Request,
  ): Promise<{ userId: string }> {
    const result = await this.auth.createUser({
      actor: actorOf(claims),
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return { userId: result.userId };
    }
    if (result.reason === 'forbidden') {
      throw new ForbiddenException({
        code: 'forbidden',
        message: 'Admin privileges are required',
      });
    }
    throw new ConflictException({
      message:
        result.reason === 'duplicate_email'
          ? 'Email already registered'
          : 'Phone already registered',
      code: result.reason,
    });
  }

  @Get()
  @ApiOperation({
    summary: 'List users, newest first (ADMIN only)',
    description:
      'The EFFECTIVE permission set per row: the rows for STAFF, empty for ADMIN ' +
      '(implicit catalog) and CUSTOMER (none).',
  })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 20, maximum: 100 } })
  @ApiQuery({ name: 'offset', required: false, schema: { type: 'integer', default: 0 } })
  @ApiQuery({ name: 'role', required: false, schema: { type: 'string', enum: ['ADMIN', 'STAFF', 'CUSTOMER'] } })
  @ApiQuery({ name: 'status', required: false, schema: { type: 'string', enum: ['PENDING', 'ACTIVE', 'SUSPENDED'] } })
  @ApiResponse({
    status: 200,
    description: 'One page of users',
    schema: {
      type: 'object',
      required: ['users', 'total', 'limit', 'offset'],
      properties: {
        users: { type: 'array', items: USER_SUMMARY_SCHEMA },
        total: { type: 'integer', example: 2 },
        limit: { type: 'integer', example: 20 },
        offset: { type: 'integer', example: 0 },
      },
    },
  })
  @ApiResponse({ status: 400, ...errorResponse('Query failed schema validation') })
  @ApiResponse({ status: 401, ...errorResponse('Missing, invalid or revoked access token') })
  @ApiResponse({ status: 403, ...errorResponse('The caller is not an ACTIVE ADMIN') })
  async list(
    @Query(new ZodValidationPipe(listUsersQuerySchema)) query: ListUsersQuery,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<UsersPage> {
    const result = await this.auth.listUsers({
      actor: actorOf(claims),
      ...query,
    });
    if (!result.ok) {
      throw new ForbiddenException({
        code: 'forbidden',
        message: 'Admin privileges are required',
      });
    }
    return {
      users: result.users,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    };
  }

  @Patch(':userId/permissions')
  @ApiOperation({
    summary: 'Replace a STAFF account permission set (ADMIN only)',
    description:
      'A FULL replacement: an empty array revokes everything. The next refresh of ' +
      'the account re-resolves the claim — no event, no push.',
  })
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiBody(SET_PERMISSIONS_BODY)
  @ApiResponse({
    status: 200,
    description: 'The applied set',
    schema: {
      type: 'object',
      required: ['userId', 'permissions'],
      properties: {
        userId: { type: 'string', format: 'uuid' },
        permissions: { type: 'array', items: { type: 'string' } },
      },
      example: {
        userId: '018f0000-0000-7cc2-9d3e-0000000000e1',
        permissions: ['sales:read', 'sales:write'],
      },
    },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body or parameter failed schema validation') })
  @ApiResponse({ status: 401, ...errorResponse('Missing, invalid or revoked access token') })
  @ApiResponse({ status: 403, ...errorResponse('The caller is not an ACTIVE ADMIN') })
  @ApiResponse({ status: 404, ...errorResponse('No such user') })
  @ApiResponse({ status: 409, ...errorResponse('Permissions apply to STAFF only') })
  async setPermissions(
    @Param('userId', new ZodValidationPipe(userIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(setPermissionsBodySchema)) body: SetPermissionsBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Req() request: Request,
  ): Promise<{ userId: string; permissions: string[] }> {
    const result = await this.auth.setPermissions({
      actor: actorOf(claims),
      userId,
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return { userId: result.userId, permissions: result.permissions };
    }
    if (result.reason === 'forbidden') {
      throw new ForbiddenException({
        code: 'forbidden',
        message: 'Admin privileges are required',
      });
    }
    if (result.reason === 'not_found') {
      throw new NotFoundException({
        code: 'user_not_found',
        message: 'User not found',
      });
    }
    throw new ConflictException({
      message: 'Permissions apply to STAFF accounts only',
      code: result.reason,
    });
  }

  @Patch(':userId/status')
  @ApiOperation({
    summary: 'Change a user status (ADMIN only)',
    description:
      'SUSPENDED revokes every live session of the user and emits ' +
      'auth.user.status-changed + auth.session.revoked. Idempotent: the end state ' +
      'already held answers 200 without events. PENDING can only be activated by ' +
      'the first successful OTP (04-auth.md rule 6).',
  })
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiBody(SET_STATUS_BODY)
  @ApiResponse({
    status: 200,
    description: 'The applied status',
    schema: {
      type: 'object',
      required: ['userId', 'status'],
      properties: {
        userId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'] },
      },
      example: { userId: '018f0000-0000-7cc2-9d3e-0000000000c1', status: 'SUSPENDED' },
    },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body or parameter failed schema validation') })
  @ApiResponse({ status: 401, ...errorResponse('Missing, invalid or revoked access token') })
  @ApiResponse({ status: 403, ...errorResponse('The caller is not an ACTIVE ADMIN') })
  @ApiResponse({ status: 404, ...errorResponse('No such user') })
  @ApiResponse({ status: 409, ...errorResponse('A PENDING account cannot be activated by an admin') })
  async setStatus(
    @Param('userId', new ZodValidationPipe(userIdParamSchema)) userId: string,
    @Body(new ZodValidationPipe(setStatusBodySchema)) body: SetStatusBody,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Req() request: Request,
  ): Promise<{ userId: string; status: 'ACTIVE' | 'SUSPENDED' }> {
    const result = await this.auth.setStatus({
      actor: actorOf(claims),
      userId,
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return { userId: result.userId, status: result.status };
    }
    if (result.reason === 'forbidden') {
      throw new ForbiddenException({
        code: 'forbidden',
        message: 'Admin privileges are required',
      });
    }
    if (result.reason === 'not_found') {
      throw new NotFoundException({
        code: 'user_not_found',
        message: 'User not found',
      });
    }
    throw new ConflictException({
      message: 'A PENDING account is activated by its first OTP verification',
      code: result.reason,
    });
  }
}
