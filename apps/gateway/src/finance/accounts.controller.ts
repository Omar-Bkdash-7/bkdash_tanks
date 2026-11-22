import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_ACCOUNTS_LIST_RPC,
  accountTypeSchema,
  financeAccountsListMessageSchema,
  financeAccountsListResponseSchema,
  financeCurrencySchema,
  type FinanceAccountsListResponse,
} from '@bkdash/contracts';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The finance accounts (M5.10): `/v1/accounts`, the read half of the surface
 * the money ledger is operated through. A balance is computed by finance
 * (`openingBalance` plus its entries, 10-finance.md rule 1), never stored, so
 * this route answers the same number the reports do.
 *
 * Reading is `finance:read`: the accounts are the books, and the seeded
 * cashboxes every payment books to (rule 4) are found here.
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
    return this.rpc.call<FinanceAccountsListResponse>({
      queue: FINANCE_ACCOUNTS_LIST_RPC,
      request: financeAccountsListMessageSchema,
      payload: query,
      response: financeAccountsListResponseSchema,
    });
  }
}
