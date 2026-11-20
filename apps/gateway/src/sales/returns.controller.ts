import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_RETURNS_CREATE_RPC,
  SALES_RETURNS_GET_RPC,
  SALES_RETURNS_LIST_RPC,
  SALES_RETURNS_RETRY_RPC,
  salesReturnCreateMessageSchema,
  salesReturnCreateResponseSchema,
  salesReturnGetMessageSchema,
  salesReturnGetResponseSchema,
  salesReturnRetryMessageSchema,
  salesReturnRetryResponseSchema,
  salesReturnSnapshotSchema,
  salesReturnStatusSchema,
  salesReturnInventoryStatusSchema,
  salesReturnsListMessageSchema,
  salesReturnsListResponseSchema,
  type AccessTokenClaims,
  type SalesReturnCreateMessage,
  type SalesReturnCreateResponse,
  type SalesReturnGetMessage,
  type SalesReturnGetResponse,
  type SalesReturnRetryMessage,
  type SalesReturnRetryResponse,
  type SalesReturnSnapshot,
  type SalesReturnsListMessage,
  type SalesReturnsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The sales returns routes (M4.11 over M4.9): `/v1/returns`.
 *
 * A return is confirmed in the request that writes it — the credit must exist
 * the moment the goods come back — so there is no draft and no confirm route.
 * Two follow-ups exist: `POST /:id/retry` republishes a restock inventory
 * refused (`FAILED`, a person decides), and the monitor (`sales.returns.monitor`)
 * asks again about one nobody answered (`PENDING`, a CronJob decides).
 *
 * Writes need `sales:write`; the reads are `sales:read` and take the same
 * `customerId` hard scope as an invoice.
 */

const returnIdSchema = z.uuid();

const KEY_DESCRIPTION =
  'Same key + same body returns the first answer (409 key_conflict on a different body).';

export const returnsListQuerySchema = z
  .object({
    customerId: z.uuid().optional(),
    invoiceId: z.uuid().optional(),
    status: salesReturnStatusSchema.optional(),
    inventoryStatus: salesReturnInventoryStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = salesReturnCreateMessageSchema.omit({
  actor: true,
  idempotencyKey: true,
});

const RETURN_EXAMPLE = {
  invoiceId: '018f0000-0000-7cc2-9d3e-0000000000d1',
  reason: 'two cartons came back damaged',
  returnDate: '2026-04-05',
  lines: [
    {
      invoiceLineId: '018f0000-0000-7cc2-9d3e-0000000000b1',
      quantity: '2',
      condition: 'RESTOCK',
    },
  ],
};

@ApiTags('returns')
@ApiBearerAuth('authAccessToken')
@Controller('returns')
export class ReturnsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'List returns, newest first' })
  async list(
    @Query(new ZodValidationPipe(returnsListQuerySchema))
    query: z.infer<typeof returnsListQuerySchema>,
  ): Promise<Omit<SalesReturnsListResponse, 'ok'>> {
    const payload: SalesReturnsListMessage = query;
    return this.rpc.call<SalesReturnsListResponse>({
      queue: SALES_RETURNS_LIST_RPC,
      request: salesReturnsListMessageSchema,
      payload,
      response: salesReturnsListResponseSchema,
    });
  }

  @Get(':returnId')
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'One return with its lines' })
  async get(
    @Param('returnId', new ZodValidationPipe(returnIdSchema))
    returnId: string,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const payload: SalesReturnGetMessage = { returnId };
    const response = await this.rpc.call<SalesReturnGetResponse>({
      queue: SALES_RETURNS_GET_RPC,
      request: salesReturnGetMessageSchema,
      payload,
      response: salesReturnGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: KEY_DESCRIPTION,
    schema: { type: 'string', example: 'return-2026-04-05-001' },
  })
  @ApiOperation({
    summary: 'Confirm a return: credit the customer, restock the RESTOCK lines',
    description:
      'Each line names an invoice line, a quantity no larger than what is ' +
      'left, and RESTOCK or SCRAP. A SCRAP line moves no stock.',
  })
  @ApiBody({
    schema: { type: 'object' },
    examples: {
      restock: { summary: 'Two cartons back to stock', value: RETURN_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, description: 'The CONFIRMED return' })
  @ApiResponse({ status: 422, description: 'exceeds_sold_quantity / missing_cost' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ salesReturn: SalesReturnSnapshot }> {
    const key = idempotencyKey?.trim();
    if (key === undefined || key.length < 8) {
      throwRefusal(
        'invalid_key',
        'an Idempotency-Key header of at least 8 characters is required',
      );
    }
    const payload: SalesReturnCreateMessage = {
      ...body,
      idempotencyKey: key,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SalesReturnCreateResponse>({
      queue: SALES_RETURNS_CREATE_RPC,
      request: salesReturnCreateMessageSchema,
      payload,
      response: salesReturnCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { salesReturn: response.salesReturn };
  }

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

export { salesReturnSnapshotSchema };
