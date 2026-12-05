import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_TRANSFERS_CREATE_RPC,
  FINANCE_TRANSFERS_GET_RPC,
  FINANCE_TRANSFERS_LIST_RPC,
  financeTransferCreateMessageSchema,
  financeTransferCreateResponseSchema,
  financeTransferGetMessageSchema,
  financeTransferGetResponseSchema,
  financeTransfersListMessageSchema,
  financeTransfersListResponseSchema,
  type AccessTokenClaims,
  type AccountTransferSnapshot,
  type FinanceTransferCreateMessage,
  type FinanceTransferCreateResponse,
  type FinanceTransferGetResponse,
  type FinanceTransfersListMessage,
  type FinanceTransfersListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The transfers and the currency exchange (M5.6's document, M5.10's route):
 * `/v1/transfers`. One transfer between two accounts writes two `TRANSFER`
 * entries in one transaction; between two currencies, finance derives the
 * second amount from the given (or the current official) rate rather than
 * trusting a client's arithmetic.
 *
 * Both directions are `finance:write` and `finance:read`: a transfer moves
 * money, so it is not a read.
 */

const transferIdSchema = z.uuid();

const createBodySchema = financeTransferCreateMessageSchema.omit({ actor: true });

/**
 * HTTP query numbers arrive as strings. The RPC message keeps `z.int()` (it is
 * a JSON number on the wire), so the route coerces the two paging fields here
 * and forwards the parsed numbers; sending `limit=20` must not be a 400.
 */
const listQuerySchema = financeTransfersListMessageSchema.extend({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('transfers')
export class TransfersController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('finance:write')
  @ApiOperation({
    summary: 'Transfer between two accounts (a currency exchange when they differ)',
    description:
      'The second amount is derived: base-per-foreign rate, multiplied from the foreign side and divided the other way.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ transfer: AccountTransferSnapshot }> {
    const payload: FinanceTransferCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceTransferCreateResponse>({
      queue: FINANCE_TRANSFERS_CREATE_RPC,
      request: financeTransferCreateMessageSchema,
      payload,
      response: financeTransferCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { transfer: response.transfer };
  }

  /**
   * The transfer list a finance screen reads (P0.6): one page, newest first,
   * filtered by account, status and an inclusive date range.
   */
  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'List transfers, newest first',
    description:
      'Paged; filter by either account, status and an inclusive `transferDate` ' +
      'range. `total` counts the filtered rows.',
  })
  async list(
    @Query(new ZodValidationPipe(listQuerySchema))
    query: FinanceTransfersListMessage,
  ): Promise<Omit<FinanceTransfersListResponse, 'ok'>> {
    const response = await this.rpc.call<FinanceTransfersListResponse>({
      queue: FINANCE_TRANSFERS_LIST_RPC,
      request: financeTransfersListMessageSchema,
      payload: query,
      response: financeTransfersListResponseSchema,
    });
    return {
      transfers: response.transfers,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Get(':transferId')
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'Read one transfer' })
  async get(
    @Param('transferId', new ZodValidationPipe(transferIdSchema))
    transferId: string,
  ): Promise<{ transfer: AccountTransferSnapshot }> {
    const response = await this.rpc.call<FinanceTransferGetResponse>({
      queue: FINANCE_TRANSFERS_GET_RPC,
      request: financeTransferGetMessageSchema,
      payload: { transferId },
      response: financeTransferGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { transfer: response.transfer };
  }
}
