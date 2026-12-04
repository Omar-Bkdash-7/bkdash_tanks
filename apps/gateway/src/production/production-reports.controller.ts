import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_REPORTS_FUEL_RPC,
  PRODUCTION_REPORTS_OUTPUT_RPC,
  PRODUCTION_REPORTS_WASTE_RPC,
  businessDateSchema,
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
export const periodQuery = z
  .object({
    from: businessDateSchema,
    to: businessDateSchema,
    equipmentId: z.uuid().optional(),
    itemId: z.uuid().optional(),
  })
  .strict();

@ApiTags('production')
@ApiBearerAuth('authAccessToken')
@Controller('production-runs/reports')
export class ProductionReportsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get('waste')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'Material waste: planned against actual, per run' })
  async waste(
    @Query(new ZodValidationPipe(periodQuery))
    query: z.infer<typeof periodQuery>,
  ): Promise<Omit<ProductionWasteReportResponse, 'ok'>> {
    const payload = {
      from: query.from,
      to: query.to,
      ...(query.equipmentId === undefined
        ? {}
        : { equipmentId: query.equipmentId }),
      ...(query.itemId === undefined ? {} : { itemId: query.itemId }),
    };
    return this.rpc.callWithoutOk<ProductionWasteReportResponse>({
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
  ): Promise<Omit<ProductionOutputReportResponse, 'ok'>> {
    return this.rpc.callWithoutOk<ProductionOutputReportResponse>({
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
  ): Promise<Omit<ProductionFuelReportResponse, 'ok'>> {
    return this.rpc.callWithoutOk<ProductionFuelReportResponse>({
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
