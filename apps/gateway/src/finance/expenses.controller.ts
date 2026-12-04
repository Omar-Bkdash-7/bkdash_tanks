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
  FINANCE_EXPENSES_CREATE_RPC,
  FINANCE_EXPENSES_GET_RPC,
  FINANCE_EXPENSES_LIST_RPC,
  financeExpenseCreateMessageSchema,
  financeExpenseCreateResponseSchema,
  financeExpenseGetMessageSchema,
  financeExpenseGetResponseSchema,
  financeExpensesListMessageSchema,
  financeExpensesListResponseSchema,
  type AccessTokenClaims,
  type FinanceExpenseCreateMessage,
  type FinanceExpenseCreateResponse,
  type FinanceExpenseGetResponse,
  type FinanceExpensesListMessage,
  type FinanceExpensesListResponse,
  type ExpenseSnapshot,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The expenses (M5.10): `/v1/expenses`, the route a side cost is entered
 * through. Recording an expense posts its negative `EXPENSE` ledger entry on
 * the account's currency inside finance (10-finance.md rule 1), so this route
 * carries no arithmetic: it forwards the document, and the service refuses a
 * currency that does not match the account's (`currency_mismatch`).
 *
 * Writing is `finance:write`; reading one expense back is `finance:read`.
 */

const expenseIdSchema = z.uuid();

const createBodySchema = financeExpenseCreateMessageSchema.omit({ actor: true });

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('expenses')
export class ExpensesController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('finance:write')
  @ApiOperation({
    summary: 'Record an expense',
    description:
      'Posts a negative EXPENSE entry on the account in its currency; the base amount follows the given fxRate.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ expense: ExpenseSnapshot }> {
    const payload: FinanceExpenseCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceExpenseCreateResponse>({
      queue: FINANCE_EXPENSES_CREATE_RPC,
      request: financeExpenseCreateMessageSchema,
      payload,
      response: financeExpenseCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { expense: response.expense };
  }

  /**
   * The expense list a finance screen reads (P0.6): one page, newest first,
   * with the filters the ledger has — category, account, status, an inclusive
   * date range. `total` is the filtered count, so a pager can show real pages.
   */
  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'List expenses, newest first',
    description:
      'Paged; filter by category, account, status and an inclusive date range. ' +
      '`total` counts the filtered rows.',
  })
  async list(
    @Query(new ZodValidationPipe(financeExpensesListMessageSchema))
    query: FinanceExpensesListMessage,
  ): Promise<Omit<FinanceExpensesListResponse, 'ok'>> {
    const response = await this.rpc.call<FinanceExpensesListResponse>({
      queue: FINANCE_EXPENSES_LIST_RPC,
      request: financeExpensesListMessageSchema,
      payload: query,
      response: financeExpensesListResponseSchema,
    });
    return {
      expenses: response.expenses,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Get(':expenseId')
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'Read one expense' })
  async get(
    @Param('expenseId', new ZodValidationPipe(expenseIdSchema))
    expenseId: string,
  ): Promise<{ expense: ExpenseSnapshot }> {
    const response = await this.rpc.call<FinanceExpenseGetResponse>({
      queue: FINANCE_EXPENSES_GET_RPC,
      request: financeExpenseGetMessageSchema,
      payload: { expenseId },
      response: financeExpenseGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { expense: response.expense };
  }
}
