import { Controller, Get, Inject } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  INVENTORY_UNITS_LIST_RPC,
  unitsListMessageSchema,
  unitsListResponseSchema,
  type UnitsListResponse,
  type UnitsListMessage,
  type UnitSnapshot,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';

/**
 * The measurement units (05-inventory.md): `/v1/units`, readable so a go-live
 * import can check its unit column before it writes an item (M7.5). They are
 * seeded with the database and have no write route — an item's unit is
 * immutable once created.
 */

@ApiTags('units')
@ApiBearerAuth('authAccessToken')
@Controller('units')
export class UnitsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('inventory:read')
  @ApiOperation({ summary: 'List the measurement units' })
  async list(): Promise<{ units: UnitSnapshot[] }> {
    const payload: UnitsListMessage = {};
    const response = await this.rpc.call<UnitsListResponse>({
      queue: INVENTORY_UNITS_LIST_RPC,
      request: unitsListMessageSchema,
      payload,
      response: unitsListResponseSchema,
    });
    return { units: response.units };
  }
}
