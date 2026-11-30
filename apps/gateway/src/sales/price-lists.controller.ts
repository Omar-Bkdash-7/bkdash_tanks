import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  SALES_PRICE_LISTS_CREATE_RPC,
  SALES_PRICE_LISTS_GET_RPC,
  SALES_PRICE_LISTS_LIST_RPC,
  SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
  SALES_PRICE_LISTS_UPDATE_RPC,
  SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
  priceListCreateMessageSchema,
  priceListCreateResponseSchema,
  priceListDetailSchema,
  priceListGetMessageSchema,
  priceListGetResponseSchema,
  priceListItemRemoveMessageSchema,
  priceListItemRemoveResponseSchema,
  priceListItemUpsertMessageSchema,
  priceListItemUpsertResponseSchema,
  priceListUpdateMessageSchema,
  priceListUpdateResponseSchema,
  priceListsListMessageSchema,
  priceListsListResponseSchema,
  salesCurrencySchema,
  type AccessTokenClaims,
  type PriceListCreateMessage,
  type PriceListCreateResponse,
  type PriceListDetail,
  type PriceListGetMessage,
  type PriceListGetResponse,
  type PriceListItemRemoveMessage,
  type PriceListItemRemoveResponse,
  type PriceListItemUpsertMessage,
  type PriceListItemUpsertResponse,
  type PriceListUpdateMessage,
  type PriceListUpdateResponse,
  type PriceListsListMessage,
  type PriceListsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The price-list routes (M4.11, 08-sales.md `price_list_items`):
 * `/v1/price-lists`.
 *
 * A list is never replaced wholesale: items travel through their own two
 * routes, so two buyers editing different tiers cannot overwrite each other.
 * One price per (item, currency, quantity tier) — the applied price is the
 * highest tier at or below the ordered quantity.
 */

const priceListIdSchema = z.uuid();
const itemIdSchema = z.uuid();

export const priceListsListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    includeInactive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .default(false),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const removeItemQuerySchema = z
  .object({
    currency: salesCurrencySchema,
    minQty: z
      .string()
      .trim()
      .regex(/^\d{1,15}(\.\d{1,3})?$/)
      .default('1'),
  })
  .strict();

const createBodySchema = priceListCreateMessageSchema.omit({ actor: true });
const updateBodySchema = priceListUpdateMessageSchema.omit({
  actor: true,
  priceListId: true,
});
const upsertItemsBodySchema = priceListItemUpsertMessageSchema.omit({
  actor: true,
  priceListId: true,
});

const LIST_EXAMPLE = {
  code: 'WHOLESALE',
  name: 'Wholesale',
  isDefault: false,
  items: [
    {
      itemId: '018f0000-0000-7cc2-9d3e-0000000000a1',
      currency: 'SYP',
      minQty: '12',
      unitPrice: '11000',
    },
  ],
};

@ApiTags('price-lists')
@ApiBearerAuth('authAccessToken')
@Controller('price-lists')
export class PriceListsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'List price lists' })
  async list(
    @Query(new ZodValidationPipe(priceListsListQuerySchema))
    query: z.infer<typeof priceListsListQuerySchema>,
  ): Promise<Omit<PriceListsListResponse, 'ok'>> {
    const payload: PriceListsListMessage = query;
    return this.rpc.callWithoutOk<PriceListsListResponse>({
      queue: SALES_PRICE_LISTS_LIST_RPC,
      request: priceListsListMessageSchema,
      payload,
      response: priceListsListResponseSchema,
    });
  }

  @Get(':priceListId')
  @RequirePermissions('sales:read')
  @ApiOperation({ summary: 'One price list with its tiers' })
  async get(
    @Param('priceListId', new ZodValidationPipe(priceListIdSchema))
    priceListId: string,
  ): Promise<{ priceList: PriceListDetail }> {
    const payload: PriceListGetMessage = { priceListId };
    const response = await this.rpc.call<PriceListGetResponse>({
      queue: SALES_PRICE_LISTS_GET_RPC,
      request: priceListGetMessageSchema,
      payload,
      response: priceListGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { priceList: response.priceList };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('sales:write')
  @ApiOperation({ summary: 'Create a price list, optionally with its tiers' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { wholesale: { summary: 'A wholesale list with one tier', value: LIST_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The list with its items' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ priceList: PriceListDetail }> {
    const payload: PriceListCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PriceListCreateResponse>({
      queue: SALES_PRICE_LISTS_CREATE_RPC,
      request: priceListCreateMessageSchema,
      payload,
      response: priceListCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { priceList: response.priceList };
  }

  @Patch(':priceListId')
  @RequirePermissions('sales:write')
  @ApiOperation({ summary: 'Rename, activate or default a list' })
  async update(
    @Param('priceListId', new ZodValidationPipe(priceListIdSchema))
    priceListId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ priceList: PriceListDetail }> {
    const payload: PriceListUpdateMessage = {
      ...body,
      priceListId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PriceListUpdateResponse>({
      queue: SALES_PRICE_LISTS_UPDATE_RPC,
      request: priceListUpdateMessageSchema,
      payload,
      response: priceListUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { priceList: response.priceList };
  }

  @Post(':priceListId/items')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('sales:write')
  @ApiOperation({
    summary: 'Set or replace price tiers',
    description: 'The SKU and the name come from inventory, never from the caller.',
  })
  async upsertItems(
    @Param('priceListId', new ZodValidationPipe(priceListIdSchema))
    priceListId: string,
    @Body(new ZodValidationPipe(upsertItemsBodySchema))
    body: z.infer<typeof upsertItemsBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ priceList: PriceListDetail }> {
    const payload: PriceListItemUpsertMessage = {
      ...body,
      priceListId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PriceListItemUpsertResponse>({
      queue: SALES_PRICE_LISTS_UPSERT_ITEM_RPC,
      request: priceListItemUpsertMessageSchema,
      payload,
      response: priceListItemUpsertResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { priceList: response.priceList };
  }

  @Delete(':priceListId/items/:itemId')
  @RequirePermissions('sales:write')
  @ApiOperation({ summary: 'Remove one tier of one item' })
  async removeItem(
    @Param('priceListId', new ZodValidationPipe(priceListIdSchema))
    priceListId: string,
    @Param('itemId', new ZodValidationPipe(itemIdSchema)) itemId: string,
    @Query(new ZodValidationPipe(removeItemQuerySchema))
    query: z.infer<typeof removeItemQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ priceList: PriceListDetail }> {
    const payload: PriceListItemRemoveMessage = {
      ...query,
      priceListId,
      itemId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PriceListItemRemoveResponse>({
      queue: SALES_PRICE_LISTS_REMOVE_ITEM_RPC,
      request: priceListItemRemoveMessageSchema,
      payload,
      response: priceListItemRemoveResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { priceList: response.priceList };
  }
}

export { priceListDetailSchema };
