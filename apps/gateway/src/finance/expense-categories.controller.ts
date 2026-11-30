import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_CATEGORIES_LIST_RPC,
  expenseCategoriesListMessageSchema,
  expenseCategoriesListResponseSchema,
  type ExpenseCategoriesListResponse,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The expense categories (M5.10): `/v1/expense-categories`. An expense names a
 * category, and the category's code is the dimension the `expenses.total`
 * projection keeps (10-finance.md), so a screen that records an expense starts
 * by listing these instead of guessing an id.
 *
 * The seed creates the everyday set (RENT, UTILITIES, FUEL, ...); reading is
 * `finance:read` like the rest of the books.
 */

export const expenseCategoriesListQuerySchema = z
  .object({
    isActive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

type ExpenseCategoriesListQuery = z.infer<
  typeof expenseCategoriesListQuerySchema
>;

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('expense-categories')
export class ExpenseCategoriesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'List the expense categories' })
  async list(
    @Query(new ZodValidationPipe(expenseCategoriesListQuerySchema))
    query: ExpenseCategoriesListQuery,
  ): Promise<Omit<ExpenseCategoriesListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<ExpenseCategoriesListResponse>({
      queue: FINANCE_CATEGORIES_LIST_RPC,
      request: expenseCategoriesListMessageSchema,
      payload: query,
      response: expenseCategoriesListResponseSchema,
    });
  }
}
