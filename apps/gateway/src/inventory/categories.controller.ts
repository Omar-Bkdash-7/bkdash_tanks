import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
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
  INVENTORY_CATEGORIES_CREATE_RPC,
  INVENTORY_CATEGORIES_LIST_RPC,
  categoriesListMessageSchema,
  categoriesListResponseSchema,
  categoryCreateMessageSchema,
  categoryCreateResponseSchema,
  type AccessTokenClaims,
  type CategoriesListMessage,
  type CategoriesListResponse,
  type CategoryCreateMessage,
  type CategoryCreateResponse,
  type CategorySnapshot,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The item categories (05-inventory.md): `/v1/categories`. Items name a
 * category, so the go-live import (M7.5) needs to read the existing names and
 * add the missing ones before it creates its items.
 *
 * The create has no refusal of its own — a category carries no unique key —
 * which is why an import looks a name up before it writes one.
 */

export const categoriesListQuerySchema = z
  .object({
    includeInactive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = categoryCreateMessageSchema.omit({ actor: true });

const CREATE_CATEGORY_EXAMPLE = { name: 'خزانات', nameEn: 'Tanks', sortOrder: 10 };

@ApiTags('categories')
@ApiBearerAuth('authAccessToken')
@Controller('categories')
export class CategoriesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('inventory:read')
  @ApiOperation({ summary: 'List the item categories' })
  async list(
    @Query(new ZodValidationPipe(categoriesListQuerySchema))
    query: z.infer<typeof categoriesListQuerySchema>,
  ): Promise<Omit<CategoriesListResponse, 'ok'>> {
    const payload: CategoriesListMessage = {
      ...query,
      includeInactive: query.includeInactive ?? false,
    };
    return this.rpc.callWithoutOk<CategoriesListResponse>({
      queue: INVENTORY_CATEGORIES_LIST_RPC,
      request: categoriesListMessageSchema,
      payload,
      response: categoriesListResponseSchema,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('inventory:adjust')
  @ApiOperation({ summary: 'Create a category' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { tanks: { summary: 'A category', value: CREATE_CATEGORY_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The created category' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ category: CategorySnapshot }> {
    const payload: CategoryCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<CategoryCreateResponse>({
      queue: INVENTORY_CATEGORIES_CREATE_RPC,
      request: categoryCreateMessageSchema,
      payload,
      response: categoryCreateResponseSchema,
    });
    return { category: response.category };
  }
}
