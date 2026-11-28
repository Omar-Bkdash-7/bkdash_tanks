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
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  FINANCE_EXCHANGE_RATES_CURRENT_RPC,
  FINANCE_EXCHANGE_RATES_SET_RPC,
  exchangeRateSnapshotSchema,
  financeCurrencySchema,
  financeExchangeRateSetMessageSchema,
  financeExchangeRateSetResponseSchema,
  financeExchangeRatesCurrentMessageSchema,
  financeExchangeRatesCurrentResponseSchema,
  type AccessTokenClaims,
  type ExchangeRateSnapshot,
  type FinanceExchangeRateSetMessage,
  type FinanceExchangeRateSetResponse,
  type FinanceExchangeRatesCurrentResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC, EXCHANGE_RATES } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import type { ExchangeRateCache } from './exchange-rates.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The official exchange rates (M5.6's finance data, M7.6's missing surface):
 * `/v1/exchange-rates`.
 *
 * The rate is finance's (`10-finance.md` `exchange_rates`: base units per one
 * unit of the currency, current = the latest row with `effectiveAt <= now`).
 * The gateway already keeps a cache of it for the deviation warning; these
 * routes expose the same value to the app so an entry screen can prefill the
 * official rate instead of asking the user to remember it, and so an
 * authorised user can set today's rate without a database client.
 *
 * The base currency has no rate of its own — it is worth one of itself — so
 * setting one is refused as 422 `base_currency`.
 */

const createBodySchema = financeExchangeRateSetMessageSchema.omit({ actor: true });

const currentResponseSchema = z
  .object({
    baseCurrency: financeCurrencySchema,
    rates: z.array(exchangeRateSnapshotSchema),
  })
  .strict();

const setResponseSchema = z.object({ rate: exchangeRateSnapshotSchema }).strict();

const RATE_EXAMPLE = {
  currency: 'USD',
  rate: '12500',
  effectiveAt: '2026-11-28T09:00:00.000Z',
};

@ApiTags('finance')
@ApiBearerAuth('authAccessToken')
@Controller('exchange-rates')
export class ExchangeRatesController {
  constructor(
    @Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort,
    @Inject(EXCHANGE_RATES) private readonly cache: ExchangeRateCache,
  ) {}

  @Get()
  @RequirePermissions('finance:read')
  @ApiOperation({
    summary: 'Read the current official exchange rate per currency',
    description:
      'Base units per one unit of each non-base currency, with the base ' +
      'currency named so the caller never has to guess what 1 means.',
  })
  @ApiOkResponse({ schema: zodBodySchema(currentResponseSchema) })
  async current(
    @Query(new ZodValidationPipe(financeExchangeRatesCurrentMessageSchema))
    query: z.infer<typeof financeExchangeRatesCurrentMessageSchema>,
  ): Promise<Omit<FinanceExchangeRatesCurrentResponse, 'ok'>> {
    const response = await this.rpc.call<FinanceExchangeRatesCurrentResponse>({
      queue: FINANCE_EXCHANGE_RATES_CURRENT_RPC,
      request: financeExchangeRatesCurrentMessageSchema,
      payload: query,
      response: financeExchangeRatesCurrentResponseSchema,
    });
    return { baseCurrency: response.baseCurrency, rates: response.rates };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('rates:write')
  @ApiOperation({
    summary: 'Record the official exchange rate',
    description:
      'A new row effective from `effectiveAt` (default: now); the previous ' +
      'rate stays readable as the current one until then. Refused 422 ' +
      'base_currency for the base currency, a bad rate is 400 ' +
      'body_validation.',
  })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: { usd: { summary: 'Today’s USD rate', value: RATE_EXAMPLE } },
  })
  @ApiCreatedResponse({ schema: zodBodySchema(setResponseSchema) })
  @ApiResponse({ status: 422, description: 'base_currency' })
  async set(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ rate: ExchangeRateSnapshot }> {
    const payload: FinanceExchangeRateSetMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<FinanceExchangeRateSetResponse>({
      queue: FINANCE_EXCHANGE_RATES_SET_RPC,
      request: financeExchangeRateSetMessageSchema,
      payload,
      response: financeExchangeRateSetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    // Keep the deviation warning honest immediately, instead of waiting for
    // the `finance.exchange-rate.updated` consumer to come round.
    this.cache.set(response.rate.currency, response.rate.rate);
    return { rate: response.rate };
  }
}
