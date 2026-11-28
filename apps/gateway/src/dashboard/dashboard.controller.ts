import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { zodBodySchema } from '../http/api-schema.js';
import {
  dashboardResponseSchema,
  type DashboardResponse,
} from './dashboard.schemas.js';
import { DashboardService } from './dashboard.service.js';

/**
 * `GET /v1/dashboard` (M5.9.2): the live screen's numbers, composed by the
 * gateway from the owning services. `reports:read` is the whole rule — a user
 * who may read the reports may see the dashboard, and no other permission adds
 * anything here.
 *
 * A service that is down marks its part instead of failing the request; the
 * answer is a normal 200 with `partial: true` and the missing section's reason.
 */
@ApiTags('dashboard')
@ApiBearerAuth('authAccessToken')
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get()
  @RequirePermissions('reports:read')
  @ApiOperation({
    summary: 'Receivables, payables, stock value, cash and today sales',
    description:
      'Composed in parallel with a per-service timeout; a missing part is marked in place.',
  })
  @ApiOkResponse({ schema: zodBodySchema(dashboardResponseSchema) })
  async get(): Promise<DashboardResponse> {
    return this.dashboard.snapshot();
  }
}
