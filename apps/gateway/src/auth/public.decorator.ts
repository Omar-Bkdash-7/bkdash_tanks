import { SetMetadata } from '@nestjs/common';
import { IS_PUBLIC_KEY } from './auth.constants.js';

/**
 * Marks a route as open: the JWT, roles and permissions guards all skip it.
 * For infrastructure routes inside the shared health module (which cannot
 * carry this decorator) the JWT guard also exempts the `/health/*` paths.
 */
export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(IS_PUBLIC_KEY, true);
