import { createHash } from 'node:crypto';
import { Controller, Get, Headers, HttpStatus, Inject, Res } from '@nestjs/common';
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
 * (M7.9, P0.4): which currencies this deployment uses, the factory calendar,
 * and the representation limits of the contract.
 *
 * It is `@Public`: an app needs it before the first login, and it contains no
 * customer data and no secret. Everything it returns is already part of the
 * `/v1` contract — this route just names it once, so a client never hardcodes
 * the deployment's currency pair, time zone, decimal scales or page limits.
 *
 * Every value comes from configuration. The decimal scales used to be literals
 * in this file, which meant an operator could not lower them for a currency
 * with no minor unit without a code change; the ranges below are the
 * contract's own limits, so configuration can only move INSIDE what the
 * published schemas accept.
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
        amountDecimals: z.int().min(0).max(2),
        priceDecimals: z.int().min(0).max(6),
        quantityDecimals: z.int().min(0).max(3),
      })
      .strict(),
    pagination: z
      .object({
        defaultLimit: z.int().min(1).max(200),
        maxLimit: z.int().min(1).max(200),
      })
      .strict(),
    auth: z
      .object({
        accessTokenTtlSeconds: z.int().positive(),
        /**
         * The minimum seconds between two OTP sends. Optional in the schema —
         * adding a required property to a published response is a breaking
         * change — but always sent. It is auth's own variable, not a gateway
         * copy, so the countdown cannot disagree with the 429 the server
         * answers.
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

/**
 * Five minutes: the document changes only with a deployment, and a client that
 * holds it revalidates with the ETag, so a stale copy costs one 304.
 */
const CONFIG_CACHE_CONTROL = 'public, max-age=300';

/** The matrix as the wire type: mutable copies of the contract's readonly rows. */
const ORDER_STATES: BootstrapConfig['orderStates'] = Object.fromEntries(
  Object.entries(ORDER_STATE_MATRIX).map(([status, rule]) => [
    status,
    { customer: [...rule.customer], staff: [...rule.staff] },
  ]),
);

/**
 * The ETag of a configuration payload: a strong tag derived from the body
 * itself, so two gateways behind one address answer the same tag for the same
 * deployment and a changed value always changes the tag.
 *
 * Truncated to 27 base64url characters (162 bits) — far beyond collision
 * range for a document that changes a handful of times per deployment, and
 * short enough to keep headers readable in a log.
 */
export function configEtagOf(body: unknown): string {
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('base64url');
  return `"${digest.slice(0, 27)}"`;
}

/**
 * Whether `If-None-Match` (RFC 9110) covers `etag`: any listed tag matches,
 * `*` matches anything, and a weak tag (`W/"…"`) matches its strong form —
 * a client behind a proxy must not miss a 304 because of the W/ prefix.
 */
export function ifNoneMatchSatisfied(header: string | undefined, etag: string): boolean {
  if (header === undefined || header.trim() === '') return false;
  const weakPrefix = /^W\//;
  const strip = (tag: string): string => tag.trim().replace(weakPrefix, '');
  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === '*' || strip(candidate) === strip(etag));
}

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
      'Public: the currency pair, the factory time zone and the money, ' +
      'pagination and order-state limits of this `/v1` deployment. Read it ' +
      'once at startup and send `If-None-Match` with the `ETag` you kept; a ' +
      'matching tag answers 304 with no body. It changes only with a ' +
      'deployment.',
  })
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: 'The `ETag` of the answer already cached; a match answers 304.',
    schema: { type: 'string', example: '"gk3Q9m0oT1n5V0wJ0m8bW7R2pQk"' },
  })
  @ApiResponse({
    status: 200,
    description: 'The deployment configuration',
    schema: zodBodySchema(bootstrapConfigSchema),
    headers: {
      ETag: {
        description: 'Strong validator of this body; send it back as If-None-Match.',
        schema: { type: 'string', example: '"gk3Q9m0oT1n5V0wJ0m8bW7R2pQk"' },
      },
      'Cache-Control': {
        description: 'Cacheable, and safe to revalidate with the ETag.',
        schema: { type: 'string', example: 'public, max-age=300' },
      },
    },
  })
  @ApiResponse({
    status: 304,
    description:
      'The caller’s copy is current: `If-None-Match` matched the current ' +
      '`ETag`. Empty body by definition; keep the cached copy.',
  })
  get(@Headers('if-none-match') ifNoneMatch: string | undefined, @Res() res: Response): void {
    const body = this.payload();
    const etag = configEtagOf(body);

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', CONFIG_CACHE_CONTROL);

    if (ifNoneMatchSatisfied(ifNoneMatch, etag)) {
      res.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }
    res.status(HttpStatus.OK).json(body);
  }

  /** The body, built from configuration on every call (it is cheap and tiny). */
  private payload(): BootstrapConfig {
    return {
      apiVersion: 'v1',
      contractVersion: CONTRACT_VERSION,
      baseCurrency: this.config.baseCurrency,
      secondaryCurrency: this.config.secondaryCurrency,
      currencies: [this.config.baseCurrency, this.config.secondaryCurrency],
      factoryTimezone: this.config.factoryTimezone,
      money: {
        amountDecimals: this.config.money.amountDecimals,
        priceDecimals: this.config.money.priceDecimals,
        quantityDecimals: this.config.money.quantityDecimals,
      },
      pagination: {
        defaultLimit: this.config.pagination.defaultLimit,
        maxLimit: this.config.pagination.maxLimit,
      },
      auth: {
        accessTokenTtlSeconds: this.accessTokenTtlSeconds,
        otpResendIntervalSeconds: this.otpResendIntervalSeconds,
      },
      orderStates: ORDER_STATES,
    };
  }
}

