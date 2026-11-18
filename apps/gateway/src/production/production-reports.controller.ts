import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_REPORTS_FUEL_RPC,
  PRODUCTION_REPORTS_OUTPUT_RPC,
  PRODUCTION_REPORTS_WASTE_RPC,
  productionFuelReportMessageSchema,
  productionFuelReportResponseSchema,
  productionOutputReportMessageSchema,
  productionOutputReportResponseSchema,
  productionWasteReportMessageSchema,
  productionWasteReportResponseSchema,
  type ProductionFuelReportResponse,
  type ProductionOutputReportResponse,
  type ProductionWasteReportResponse,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The three production reports (M3.7): material waste, production per item
 * and fuel per equipment, all over an inclusive `from`/`to` business-date
 * period. Read-only, `production:read`; the services compute them from the
 * COMPLETED runs and CONFIRMED logs.
 */
const periodQuery = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    equipmentId: z.uuid().optional(),
    itemId: z.uuid().optional(),
  })
  .strict();

@ApiTags('production')
@ApiBearerAuth()
@Controller('v1/production-runs/reports')
export class ProductionReportsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get('waste')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'Material waste: planned against actual, per run' })
  async waste(
    @Query(new ZodValidationPipe(periodQuery))
    query: z.infer<typeof periodQuery>,
  ): Promise<ProductionWasteReportResponse> {
    const payload = {
      from: query.from,
      to: query.to,
      ...(query.equipmentId === undefined
        ? {}
        : { equipmentId: query.equipmentId }),
      ...(query.itemId === undefined ? {} : { itemId: query.itemId }),
    };
    return this.rpc.call<ProductionWasteReportResponse>({
      queue: PRODUCTION_REPORTS_WASTE_RPC,
      request: productionWasteReportMessageSchema,
      payload,
      response: productionWasteReportResponseSchema,
    });
  }

  @Get('output')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'Production per item: good and rejected' })
  async output(
    @Query(new ZodValidationPipe(periodQuery))
    query: z.infer<typeof periodQuery>,
  ): Promise<ProductionOutputReportResponse> {
    return this.rpc.call<ProductionOutputReportResponse>({
      queue: PRODUCTION_REPORTS_OUTPUT_RPC,
      request: productionOutputReportMessageSchema,
      payload: {
        from: query.from,
        to: query.to,
        ...(query.equipmentId === undefined
          ? {}
          : { equipmentId: query.equipmentId }),
      },
      response: productionOutputReportResponseSchema,
    });
  }

  @Get('fuel')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'Fuel use per equipment' })
  async fuel(
    @Query(new ZodValidationPipe(periodQuery))
    query: z.infer<typeof periodQuery>,
  ): Promise<ProductionFuelReportResponse> {
    return this.rpc.call<ProductionFuelReportResponse>({
      queue: PRODUCTION_REPORTS_FUEL_RPC,
      request: productionFuelReportMessageSchema,
      payload: {
        from: query.from,
        to: query.to,
        ...(query.equipmentId === undefined
          ? {}
          : { equipmentId: query.equipmentId }),
      },
      response: productionFuelReportResponseSchema,
    });
  }
}
