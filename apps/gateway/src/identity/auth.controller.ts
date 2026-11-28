import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import type { AccessTokenClaims } from '@bkdash/contracts';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { OtpRoute } from '../throttle/throttler.setup.js';
import { AUTH_RPC } from '../tokens.js';
import type { AuthRpcPort } from './auth-rpc.port.js';
import { requestContext } from './identity.request-context.js';
import {
  LOGOUT_BODY,
  ME_SCHEMA,
  OK_SCHEMA,
  OTP_REQUEST_BODY,
  OTP_VERIFY_BODY,
  REFRESH_BODY,
  REGISTER_BODY,
  TOKENS_SCHEMA,
  errorResponse,
} from './identity.openapi.js';
import {
  logoutBodySchema,
  refreshBodySchema,
  registerBodySchema,
  requestOtpBodySchema,
  verifyOtpBodySchema,
  type LogoutBody,
  type RefreshBody,
  type RegisterBody,
  type RequestOtpBody,
  type VerifyOtpBody,
} from './identity.schemas.js';

/** The token pair the login and rotation routes answer with. */
interface Tokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
}

/**
 * The public half of the identity surface (docs/tasks/m1.md M1.9;
 * docs/design/04-auth.md OTP and session rules 3-6): registration, the OTP
 * login, refresh, logout and `/me`.
 *
 * These routes own NO identity logic — the gateway has no database and no
 * signing key. Each one validates its input against the contract schema
 * (zod pipe), translates HTTP to the auth RPC message (adding the socket's
 * audit context and the request's correlation id), and maps the typed
 * `{ ok: false, reason }` answers onto the HTTP vocabulary of the shared
 * error envelope:
 *
 * - duplicate email/phone or a section conflict → **409**;
 * - a refused registration budget → **429** (retryable, unlike duplicates);
 * - a wrong or expired code, or a dead refresh family → **401**;
 * - a locked code (attempts spent) → **429**;
 * - the OTP request answers the SAME `{ ok: true }` to every caller — an
 *   existing account, an unknown one and a suppressed resend — which is
 *   design rule 3 enforced at the edge, not merely inside auth.
 *
 * `register`, `otp/*`, `refresh` and `logout` are `@Public`: their credential
 * IS the body (the OTP or the refresh token), and requiring a live access
 * token would make an expired access token un-loggable-out. The two OTP
 * routes carry `@OtpRoute()` so the stricter OTP throttler of M1.8 applies
 * on top of the general budget.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(@Inject(AUTH_RPC) private readonly auth: AuthRpcPort) {}

  @Public()
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Self-register a CUSTOMER',
    description:
      'Creates a CUSTOMER in PENDING (docs/design/04-auth.md rule 6) and publishes ' +
      'auth.user.registered through the outbox. The account is activated by the ' +
      'first successful OTP verification.',
  })
  @ApiBody(REGISTER_BODY)
  @ApiResponse({
    status: 201,
    description: 'The created user id',
    schema: {
      type: 'object',
      required: ['userId'],
      properties: { userId: { type: 'string', format: 'uuid' } },
      example: { userId: '018f0000-0000-7cc2-9d3e-0000000000c1' },
    },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  @ApiResponse({ status: 409, ...errorResponse('Email or phone already registered') })
  @ApiTooManyRequestsResponse(errorResponse('Registration budget spent for this window'))
  async register(
    @Body(new ZodValidationPipe(registerBodySchema)) body: RegisterBody,
    @Req() request: Request,
  ): Promise<{ userId: string }> {
    const result = await this.auth.register({
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return { userId: result.userId };
    }
    if (result.reason === 'rate_limited') {
      throw new HttpException(
        {
          code: 'rate_limited',
          message: 'Too many registration attempts, please try again later.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw new ConflictException({
      message:
        result.reason === 'duplicate_email'
          ? 'Email already registered'
          : 'Phone already registered',
      code: result.reason,
    });
  }

  @Public()
  @OtpRoute()
  @Post('otp/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Request a login code',
    description:
      'Always answers { ok: true } — for an existing account, an unknown one and a ' +
      'suppressed resend alike (04-auth.md OTP rule 3: no account enumeration).',
  })
  @ApiBody(OTP_REQUEST_BODY)
  @ApiResponse({
    status: 202,
    description: 'The request was accepted (the code, if any, is on its way)',
    schema: OK_SCHEMA,
    example: { ok: true },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  @ApiTooManyRequestsResponse(errorResponse('OTP route budget spent for this window'))
  async requestOtp(
    @Body(new ZodValidationPipe(requestOtpBodySchema)) body: RequestOtpBody,
    @Req() request: Request,
  ): Promise<{ ok: true }> {
    await this.auth.requestOtp({ ...body, ...requestContext(request) });
    return { ok: true };
  }

  @Public()
  @OtpRoute()
  @Post('otp/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify the login code',
    description:
      'Claims the code atomically, activates a PENDING account on its first success ' +
      'and opens the session: an access token the gateway verifies locally plus the ' +
      'refresh token that opens the rotation family.',
  })
  @ApiBody(OTP_VERIFY_BODY)
  @ApiResponse({
    status: 200,
    description: 'The session was opened',
    schema: TOKENS_SCHEMA,
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  @ApiResponse({
    status: 401,
    ...errorResponse('The code is wrong, expired, or no code was ever issued'),
  })
  @ApiTooManyRequestsResponse(errorResponse('Attempts exhausted (locked) or route budget spent'))
  async verifyOtp(
    @Body(new ZodValidationPipe(verifyOtpBodySchema)) body: VerifyOtpBody,
    @Req() request: Request,
  ): Promise<Tokens> {
    const result = await this.auth.verifyOtp({
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return tokensOf(result);
    }
    if (result.reason === 'locked') {
      throw new HttpException(
        {
          code: 'otp_locked',
          message: 'Too many attempts, request a new code',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw new UnauthorizedException({
      code: 'invalid_code',
      message: 'Invalid or expired code',
      ...(result.reason === 'invalid' && result.attemptsLeft !== undefined
        ? { attemptsLeft: result.attemptsLeft }
        : {}),
    });
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotate the refresh token',
    description:
      'Every use rotates the family (04-auth.md rule 5). Presenting an already ' +
      'rotated or revoked token answers 401 and the whole family stays revoked.',
  })
  @ApiBody(REFRESH_BODY)
  @ApiResponse({
    status: 200,
    description: 'A fresh pair; the presented token is dead',
    schema: TOKENS_SCHEMA,
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  @ApiResponse({ status: 401, ...errorResponse('Invalid or revoked refresh token') })
  async refresh(
    @Body(new ZodValidationPipe(refreshBodySchema)) body: RefreshBody,
    @Req() request: Request,
  ): Promise<Tokens> {
    const result = await this.auth.refresh({
      ...body,
      ...requestContext(request),
    });
    if (result.ok) {
      return tokensOf(result);
    }
    throw new UnauthorizedException({
      message:
        result.reason === 'revoked'
          ? 'Session revoked, please sign in again'
          : 'Invalid refresh token',
      code: 'invalid_token',
    });
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Log out',
    description:
      'Revokes the session family and emits auth.session.revoked. Idempotent and ' +
      'constant: an unknown or already dead token answers the same { ok: true }.',
  })
  @ApiBody(LOGOUT_BODY)
  @ApiResponse({
    status: 200,
    description: 'The session is gone (or already was)',
    schema: OK_SCHEMA,
    example: { ok: true },
  })
  @ApiResponse({ status: 400, ...errorResponse('Body failed schema validation') })
  async logout(
    @Body(new ZodValidationPipe(logoutBodySchema)) body: LogoutBody,
    @Req() request: Request,
  ): Promise<{ ok: true }> {
    await this.auth.logout({ ...body, ...requestContext(request) });
    return { ok: true };
  }

  @Get('me')
  @ApiBearerAuth('authAccessToken')
  @ApiOperation({
    summary: 'The verified identity of the caller',
    description:
      'Answers the claims the JWT guard verified LOCALLY — no database read, no ' +
      'round trip to auth: sub, role, permissions and the session id.',
  })
  @ApiResponse({
    status: 200,
    description: 'The verified claims',
    schema: ME_SCHEMA,
    example: {
      sub: '018f0000-0000-7cc2-9d3e-0000000000c1',
      role: 'CUSTOMER',
      permissions: [],
      sid: '018f0000-0000-7cc2-9d3e-0000000000d1',
    },
  })
  @ApiResponse({ status: 401, ...errorResponse('Missing, invalid or revoked access token') })
  me(@CurrentUser() claims: AccessTokenClaims | undefined): AccessTokenClaims {
    if (!claims) {
      throw new UnauthorizedException({
        code: 'missing_token',
        message: 'Missing bearer token',
      });
    }
    return claims;
  }
}

/** Strips the RPC `ok` discriminator from a successful token answer. */
function tokensOf(result: {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
}): Tokens {
  return {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    tokenType: result.tokenType,
    expiresInSeconds: result.expiresInSeconds,
  };
}
