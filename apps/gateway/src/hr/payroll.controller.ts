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
  HR_PAYROLL_ITEMS_PAY_RPC,
  HR_PAYROLL_PERIODS_APPROVE_RPC,
  HR_PAYROLL_PERIODS_CALCULATE_RPC,
  HR_PAYROLL_PERIODS_CANCEL_RPC,
  HR_PAYROLL_PERIODS_CREATE_RPC,
  HR_PAYROLL_PERIODS_GET_RPC,
  HR_PAYROLL_PERIODS_LIST_RPC,
  hrFxRateSchema,
  payrollItemPayMessageSchema,
  payrollItemPayResponseSchema,
  payrollItemSnapshotSchema,
  payrollPeriodApproveMessageSchema,
  payrollPeriodApproveResponseSchema,
  payrollPeriodCalculateMessageSchema,
  payrollPeriodCalculateResponseSchema,
  payrollPeriodCancelMessageSchema,
  payrollPeriodCancelResponseSchema,
  payrollPeriodCreateMessageSchema,
  payrollPeriodCreateResponseSchema,
  payrollPeriodGetMessageSchema,
  payrollPeriodGetResponseSchema,
  payrollPeriodSnapshotSchema,
  payrollPeriodsListMessageSchema,
  payrollPeriodsListResponseSchema,
  payrollStatusSchema,
  type AccessTokenClaims,
  type PayrollItemPayMessage,
  type PayrollItemPayResponse,
  type PayrollItemSnapshot,
  type PayrollPeriodApproveMessage,
  type PayrollPeriodApproveResponse,
  type PayrollPeriodCalculateMessage,
  type PayrollPeriodCalculateResponse,
  type PayrollPeriodCancelMessage,
  type PayrollPeriodCancelResponse,
  type PayrollPeriodCreateMessage,
  type PayrollPeriodCreateResponse,
  type PayrollPeriodGetResponse,
  type PayrollPeriodSnapshot,
  type PayrollPeriodsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The payroll routes (M5.4): `/v1/payroll`, flows 2 and 3 of 13-flows.md.
 *
 * Three different permissions on purpose: reading a payroll is `hr:read`,
 * opening and calculating a period is `hr:write`, approving is
 * `payroll:approve` and paying an item is `payroll:pay` — the person who
 * prepares a payroll should not be the one who releases the money.
 *
 * `fxRates` on calculate is the rate the run is computed with, because hr owns
 * no exchange rates (finance does, M5.6); the base currency is implicit.
 */

const periodIdSchema = z.uuid();
const itemIdSchema = z.uuid();

export const payrollListQuerySchema = z
  .object({
    status: payrollStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = payrollPeriodCreateMessageSchema.omit({ actor: true });
const calculateBodySchema = payrollPeriodCalculateMessageSchema.omit({
  actor: true,
  periodId: true,
});
const cancelBodySchema = payrollPeriodCancelMessageSchema.omit({
  actor: true,
  periodId: true,
});
const payBodySchema = payrollItemPayMessageSchema.omit({
  actor: true,
  itemId: true,
});

@ApiTags('payroll')
@ApiBearerAuth('authAccessToken')
@Controller('payroll')
export class PayrollController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'List payroll periods' })
  async list(
    @Query(new ZodValidationPipe(payrollListQuerySchema))
    query: z.infer<typeof payrollListQuerySchema>,
  ): Promise<Omit<PayrollPeriodsListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<PayrollPeriodsListResponse>({
      queue: HR_PAYROLL_PERIODS_LIST_RPC,
      request: payrollPeriodsListMessageSchema,
      payload: query,
      response: payrollPeriodsListResponseSchema,
    });
  }

  @Get(':periodId')
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'One period with its items' })
  async get(
    @Param('periodId', new ZodValidationPipe(periodIdSchema)) periodId: string,
  ): Promise<{ period: PayrollPeriodSnapshot; items: PayrollItemSnapshot[] }> {
    const response = await this.rpc.call<PayrollPeriodGetResponse>({
      queue: HR_PAYROLL_PERIODS_GET_RPC,
      request: payrollPeriodGetMessageSchema,
      payload: { periodId },
      response: payrollPeriodGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { period: response.period, items: response.items };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Open a payroll period',
    description: 'Starts DRAFT; the document number is PRL-YYYY-NNNNNN.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ period: PayrollPeriodSnapshot }> {
    const payload: PayrollPeriodCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PayrollPeriodCreateResponse>({
      queue: HR_PAYROLL_PERIODS_CREATE_RPC,
      request: payrollPeriodCreateMessageSchema,
      payload,
      response: payrollPeriodCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { period: response.period };
  }

  @Post(':periodId/calculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Calculate a DRAFT period',
    description:
      'Writes the snapshot and moves the period to CALCULATED. A period that is not DRAFT is 409 not_draft — the snapshot is final.',
  })
  async calculate(
    @Param('periodId', new ZodValidationPipe(periodIdSchema)) periodId: string,
    @Body(new ZodValidationPipe(calculateBodySchema))
    body: z.infer<typeof calculateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{
    period: PayrollPeriodSnapshot;
    items: number;
    totalNetBase: string;
  }> {
    const payload: PayrollPeriodCalculateMessage = {
      ...body,
      periodId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PayrollPeriodCalculateResponse>({
      queue: HR_PAYROLL_PERIODS_CALCULATE_RPC,
      request: payrollPeriodCalculateMessageSchema,
      payload,
      response: payrollPeriodCalculateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return {
      period: response.period,
      items: response.items,
      totalNetBase: response.totalNetBase,
    };
  }

  @Post(':periodId/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('payroll:approve')
  @ApiOperation({
    summary: 'Approve a calculated period',
    description: 'CALCULATED → APPROVED; the items are frozen from here.',
  })
  async approve(
    @Param('periodId', new ZodValidationPipe(periodIdSchema)) periodId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ period: PayrollPeriodSnapshot }> {
    const payload: PayrollPeriodApproveMessage = {
      periodId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PayrollPeriodApproveResponse>({
      queue: HR_PAYROLL_PERIODS_APPROVE_RPC,
      request: payrollPeriodApproveMessageSchema,
      payload,
      response: payrollPeriodApproveResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { period: response.period };
  }

  @Post(':periodId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('payroll:approve')
  @ApiOperation({
    summary: 'Cancel an unpaid period',
    description: 'Refused once any item was paid (409 already_paid).',
  })
  async cancel(
    @Param('periodId', new ZodValidationPipe(periodIdSchema)) periodId: string,
    @Body(new ZodValidationPipe(cancelBodySchema))
    body: z.infer<typeof cancelBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ period: PayrollPeriodSnapshot }> {
    const payload: PayrollPeriodCancelMessage = {
      ...body,
      periodId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PayrollPeriodCancelResponse>({
      queue: HR_PAYROLL_PERIODS_CANCEL_RPC,
      request: payrollPeriodCancelMessageSchema,
      payload,
      response: payrollPeriodCancelResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { period: response.period };
  }

  @Post('items/:itemId/pay')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('payroll:pay')
  @ApiOperation({
    summary: 'Pay one item',
    description:
      'One payment, one hr.wage.paid.v1 event; a second payment of the same item is 409 already_paid. The last payment closes the period as PAID.',
  })
  async payItem(
    @Param('itemId', new ZodValidationPipe(itemIdSchema)) itemId: string,
    @Body(new ZodValidationPipe(payBodySchema))
    body: z.infer<typeof payBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ item: PayrollItemSnapshot; period: PayrollPeriodSnapshot }> {
    const payload: PayrollItemPayMessage = {
      ...body,
      itemId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<PayrollItemPayResponse>({
      queue: HR_PAYROLL_ITEMS_PAY_RPC,
      request: payrollItemPayMessageSchema,
      payload,
      response: payrollItemPayResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { item: response.item, period: response.period };
  }
}

export {
  hrFxRateSchema,
  payrollItemSnapshotSchema,
  payrollPeriodSnapshotSchema,
};
