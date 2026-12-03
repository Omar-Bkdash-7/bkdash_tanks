import { createHash } from 'node:crypto';
import { Controller, Get, Headers, Inject, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { CONFIG, type AppConfig } from '@bkdash/common';
import { ORDER_STATE_MATRIX } from '@bkdash/contracts';
import { Public } from '../auth/public.decorator.js';
import { CONTRACT_VERSION } from '../gateway.setup.js';
import { zodBodySchema } from '../http/api-schema.js';
import { GATEWAY_ACCESS_TOKEN_TTL, OTP_RESEND_INTERVAL } from '../tokens.js';

/**
 * The bootstrap configuration a client reads before it can render a screen
 * (M7.9, the Flutter contract gap): which currencies this deployment uses,
 * the factory calendar, and the fixed representation limits of the contract.
 *
 * It is `@Public`: an app needs it before the first login, and it contains no
 * customer data and no secret. Everything it returns is already part of the
 * `/v1` contract — this route just names it once, so a client never hardcodes
 * the deployment's currency pair or time zone.
 */
const bootstrapConfigSchema = z
  .object({
    apiVersion: z.literal('v1'),
    contractVersion: z.string(),
    baseCurrency: z.string().length(3),
    secondaryCurrency: z.string().length(3),
    /** The only currencies a sales document may use, base first. */
    currencies: z.array(z.string().length(3)).length(2),
    factoryTimezone: z.string(),
    money: z
      .object({
        amountDecimals: z.literal(2),
        priceDecimals: z.literal(6),
        quantityDecimals: z.literal(3),
      })
      .strict(),
    pagination: z
      .object({
        defaultLimit: z.literal(50),
        maxLimit: z.literal(200),
      })
      .strict(),
    auth: z
      .object({
        accessTokenTtlSeconds: z.int().positive(),
        /**
         * The seconds a client must wait between two OTP requests — auth's
         * `AUTH_OTP_RESEND_INTERVAL_SECONDS` (rule 1). The app counts down
         * this value instead of a second default of its own.
         *
         * Optional in the schema, always sent: a new required response
         * property is a breaking change (`docs/api/openapi.md`, "Breaking
         * changes"), the same trade ADR-084 made for `Idempotency-Key`. A
         * client that does not find it is talking to a gateway older than
         * the field, whose auth enforced auth's old default of 60 s.
         */
        otpResendIntervalSeconds: z.int().positive().optional(),
      })
      .strict(),
    /**
     * The order state matrix (ADR-084): the transitions each audience may
     * perform from each status. The app renders the customer's buttons from
     * `customer` instead of hardcoding a copy that drifts from the guards.
     */
    orderStates: z.record(
      z.string(),
      z
        .object({
          customer: z.array(z.enum(['confirm', 'cancel', 'reject'])),
          staff: z.array(z.enum(['confirm', 'cancel', 'reject'])),
        })
        .strict(),
    ),
  })
  .strict();

export type BootstrapConfig = z.infer<typeof bootstrapConfigSchema>;

/** The matrix as the wire type: mutable copies of the contract's readonly rows. */
const ORDER_STATES: BootstrapConfig['orderStates'] = Object.fromEntries(
  Object.entries(ORDER_STATE_MATRIX).map(([status, rule]) => [
    status,
    { customer: [...rule.customer], staff: [...rule.staff] },
  ]),
);

@ApiTags('config')
@Controller('config')
export class ConfigController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(GATEWAY_ACCESS_TOKEN_TTL) private readonly accessTokenTtlSeconds: number,
    @Inject(OTP_RESEND_INTERVAL) private readonly otpResendIntervalSeconds: number,
  ) {}

  @Public()
  @Get()
  @ApiOperation({
    summary: 'The deployment bootstrap configuration',
    description:
      'Public: the currency pair, the factory time zone and the fixed money and ' +
      'pagination limits of this `/v1` deployment. Read it once at startup and ' +
      'cache it; it changes only with a deployment. It carries an `ETag`, so a ' +
      'client revalidates with `If-None-Match` and gets a `304` (and no body) ' +
      'until the deployment changes.',
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: 'The `ETag` of the answer already cached; a match answers 304.',
  })
  @ApiResponse({
    status: 200,
    description: 'The deployment configuration',
    schema: zodBodySchema(bootstrapConfigSchema),
  })
  @ApiResponse({
    status: 304,
    description: 'The cached answer is still current; the body is empty',
  })
  get(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): BootstrapConfig | undefined {
    const body = this.build();
    // A deployment fact only changes with a release, so the hash of the answer
    // IS its version — no counter to keep, and no clock in the body (a
    // `serverTime` would change the ETag on every request and defeat the 304).
    const etag = `"${createHash('sha256')
      .update(JSON.stringify(body))
      .digest('base64url')
      .slice(0, 27)}"`;
    response.setHeader('ETag', etag);
    response.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    if (ifNoneMatch === etag) {
      response.status(304);
      return undefined;
    }
    return body;
  }

  private build(): BootstrapConfig {
    return {
      apiVersion: 'v1',
      contractVersion: CONTRACT_VERSION,
      baseCurrency: this.config.baseCurrency,
      secondaryCurrency: this.config.secondaryCurrency,
      currencies: [this.config.baseCurrency, this.config.secondaryCurrency],
      factoryTimezone: this.config.factoryTimezone,
      money: {
        amountDecimals: 2,
        priceDecimals: 6,
        quantityDecimals: 3,
      },
      pagination: {
        defaultLimit: 50,
        maxLimit: 200,
      },
      auth: {
        accessTokenTtlSeconds: this.accessTokenTtlSeconds,
        otpResendIntervalSeconds: this.otpResendIntervalSeconds,
      },
      orderStates: ORDER_STATES,
    };
  }
}
