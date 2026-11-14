import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LOGGER } from '@bkdash/common';
import type { Request } from 'express';
import type { Logger as PinoLogger } from 'pino';
import { IS_PUBLIC_KEY } from './auth.constants.js';
import { JwtVerifier } from './jwt-verifier.js';

/** The shared-lib health routes the guard must always let through. */
const ALWAYS_PUBLIC = /^\/health\/(live|ready)\/?$/;

/**
 * The global authentication guard (docs/tasks/m1.md M1.7): verifies the
 * `Authorization: Bearer` access token LOCALLY with the auth public key
 * (and the `kid`) and attaches the claims to the request for the route
 * (`request.auth`). Every failure — missing, malformed, expired, bad
 * signature, wrong `kid`/issuer, wrong claims shape — is 401.
 *
 * `@Public` routes skip it, and so do the `/health/live` + `/health/ready`
 * probes (they live in the shared health module, which cannot carry the
 * decorator) and Swagger's own middleware routes (`/docs*`), which never
 * reach a Nest guard at all.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly verifier: JwtVerifier,
    private readonly reflector: Reflector,
    @Optional() @Inject(LOGGER) private readonly logger?: PinoLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.isPublic(context)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    if (ALWAYS_PUBLIC.test(request.path)) {
      return true;
    }

    const header = request.headers?.authorization;
    const token =
      typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length).trim()
        : undefined;
    if (!token) {
      throw new UnauthorizedException('Missing bearer token');
    }

    try {
      const claims = await this.verifier.verify(token);
      // The decorators and the services downstream read the claims here.
      request.auth = claims;
      return true;
    } catch (error) {
      // Never leak WHY a token failed beyond the 401 itself; the reason is
      // logged without the token bytes (redacted field `authorization`).
      this.logger?.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        'gateway.auth.rejected',
      );
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }

  private isPublic(context: ExecutionContext): boolean {
    return this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ])!;
  }
}
