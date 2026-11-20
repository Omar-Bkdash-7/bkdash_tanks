import {
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_RETURNS_RETRY_RPC,
  salesReturnRetryMessageSchema,
  salesReturnRetryResponseSchema,
  type AccessTokenClaims,
  type SalesReturnRetryMessage,
  type SalesReturnRetryResponse,
  type SalesReturnSnapshot,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The sales returns routes (M4.9 / M4.9.1, 08-sales.md rule 5):
 * `/v1/returns`.
 *
 * A return is confirmed by the request that writes it, so the only thing a
 * screen must be able to do afterwards is ask inventory again for a restock it
 * refused: `POST /:returnId/retry` republishes `sales.return.confirmed.v1`
 * under a new event id, exactly like the purchase-invoice retry (M2.8).
 * `sales:write` because it moves stock; the reads of M4.11 are not here yet.
 */

const returnIdSchema = z.uuid();

@ApiTags('returns')
@ApiBearerAuth('authAccessToken')
@Controller('returns')
export class ReturnsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post(':returnId/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Republish the restock of a return inventory refused',
    description:
      'Only a CONFIRMED return whose inventoryStatus is FAILED is retried. ' +
      'The credit is never touched: the movement key keeps the replay from ' +
      'restocking twice.',
  })
  @ApiResponse({ status: 200, description: 'The return, back to PENDING' })
  @ApiResponse({ status: 404, description: 'No such return' })
  @ApiResponse({ status: 409, description: 'not_failed — nothing to retry' })
  @ApiResponse({
    status: 422,
    description: 'nothing_to_restock — a return with no RESTOCK line',
  })
  @ApiResponse({ status: 502, description: 'The sales service did not answer' })
  @ApiResponse({ status: 503, description: 'No broker connection' })
  async retry(
    @Param('returnId', new ZodValidationPipe(returnIdSchema)) returnId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const payload: SalesReturnRetryMessage = {
      returnId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SalesReturnRetryResponse>({
      queue: SALES_RETURNS_RETRY_RPC,
      request: salesReturnRetryMessageSchema,
      payload,
      response: salesReturnRetryResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }
}
