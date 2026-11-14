import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/public.decorator.js';

/**
 * The service-identity route — deliberately `@Public` (it names the
 * service, it holds no data). It is also the canary for the global
 * prefix: the route answers at `/v1`, NOT at `/`.
 */
@Controller()
export class AppController {
  @Public()
  @Get()
  identity(): Record<string, string> {
    return { service: 'bkdash-gateway' };
  }
}
