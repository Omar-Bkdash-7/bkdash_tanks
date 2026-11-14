import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { AccessTokenClaims } from '@bkdash/contracts';

/**
 * The verified claims of the request, attached by the JWT guard under
 * `request.auth` (augmented below — `user` is left to auth frameworks we
 * do not use).
 */
declare module 'express-serve-static-core' {
  interface Request {
    auth?: AccessTokenClaims;
  }
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AccessTokenClaims | undefined =>
    ctx.switchToHttp().getRequest().auth,
);
