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
  FINANCE_ACCOUNTS_CREATE_RPC,
  FINANCE_ACCOUNTS_LIST_RPC,
  accountTypeSchema,
  financeAccountCreateMessageSchema,
  financeAccountCreateResponseSchema,
  financeAccountsListMessageSchema,
  financeAccountsListResponseSchema,
  financeCurrencySchema,
  type AccessTokenClaims,
  type FinanceAccountCreateMessage,
  type FinanceAccountCreateResponse,
  type FinanceAccountsListResponse,
  type FinancialAccountSnapshot,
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
 * The finance accounts (M5.10): `/v1/accounts`, the read half of the surface
 * the money ledger is operated through. A balance is computed by finance
 * (`openingBalance` plus its entries, 10-finance.md rule 1), never stored, so
 * this route answers the same number the reports do.
 *
 * Reading is `finance:read`: the accounts are the books, and the seeded
 * cashboxes every payment books to (rule 4) are found here.
 *
 * M7.5 added the create: a cashbox or bank arrives with its `openingBalance`
 * and `openingDate` (flow 5 of 13-flows.md), which is how the go-live import
 * opens the books. `code` is unique, so a second run clashes on 409.
 */

export const accountsListQuerySchema = z
  .object({
    currency: financeCurrencySchema.optional(),
    type: accountTypeSchema.optional(),
    isActive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

type AccountsListQuery = z.infer<typeof accountsListQuerySchema>;

const createBodySchema = financeAccountCreateMessageSchema.omit({
  actor: true,
});

const CREATE_ACCOUNT_EXAMPLE = {
  code: 'CASH-SYP',
  name: 'Main cashbox',
  type: 'CASH',
  currency: 'SYP',
  openingBalance: '1500000',
  openingDate: '2026-01-01',
  isDefault: true,
};

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('accounts')
export class AccountsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({ summary: 'List the financial accounts with their balances' })
  async list(
    @Query(new ZodValidationPipe(accountsListQuerySchema))
    query: AccountsListQuery,
  ): Promise<Omit<FinanceAccountsListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<FinanceAccountsListResponse>({
      queue: FINANCE_ACCOUNTS_LIST_RPC,
      request: financeAccountsListMessageSchema,
      payload: query,
      response: financeAccountsListResponseSchema,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('finance:write')
  @ApiOperation({
    summary: 'Open a cashbox or bank account with its opening balance',
    description:
      'The go-live opening of flow 5. A code already in use is 409 ' +
      'duplicate_code; a second default for the currency is 409 ' +
      'duplicate_default (choosing a default is the update route).',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: {
      cash: { summary: 'A cashbox with its go-live count', value: CREATE_ACCOUNT_EXAMPLE },
    },
  })
  @ApiResponse({ status: 201, description: 'The account' })
  @ApiResponse({ status: 409, description: 'duplicate_code / duplicate_default' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ account: FinancialAccountSnapshot }> {
    const payload: FinanceAccountCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceAccountCreateResponse>({
      queue: FINANCE_ACCOUNTS_CREATE_RPC,
      request: financeAccountCreateMessageSchema,
      payload,
      response: financeAccountCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { account: response.account };
  }
}
