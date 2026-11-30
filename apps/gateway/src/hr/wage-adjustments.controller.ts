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
  HR_ADJUSTMENTS_CREATE_RPC,
  HR_ADJUSTMENTS_LIST_RPC,
  HR_ADJUSTMENTS_VOID_RPC,
  wageAdjustmentCreateMessageSchema,
  wageAdjustmentCreateResponseSchema,
  wageAdjustmentKindSchema,
  wageAdjustmentStatusSchema,
  wageAdjustmentVoidMessageSchema,
  wageAdjustmentVoidResponseSchema,
  wageAdjustmentsListMessageSchema,
  wageAdjustmentsListResponseSchema,
  type AccessTokenClaims,
  type WageAdjustmentCreateMessage,
  type WageAdjustmentCreateResponse,
  type WageAdjustmentsListResponse,
  type WageAdjustmentSnapshot,
  type WageAdjustmentVoidMessage,
  type WageAdjustmentVoidResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The wage-adjustment routes (M5.4): `/v1/wage-adjustments`.
 *
 * An ADVANCE is money out of the cashbox when it is recorded, so the route
 * publishes `hr.advance.paid.v1` from the service. Voiding is refused once a
 * payroll applied the row, and settles the advance's event (ADR-059). Both
 * directions are `hr:write`: an adjustment moves money.
 */

const adjustmentIdSchema = z.uuid();

export const wageAdjustmentsListQuerySchema = z
  .object({
    workerId: z.uuid().optional(),
    kind: wageAdjustmentKindSchema.optional(),
    status: wageAdjustmentStatusSchema.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = wageAdjustmentCreateMessageSchema.omit({
  actor: true,
});
const voidBodySchema = wageAdjustmentVoidMessageSchema.omit({
  actor: true,
  adjustmentId: true,
});

@ApiTags('wage-adjustments')
@ApiBearerAuth('authAccessToken')
@Controller('wage-adjustments')
export class WageAdjustmentsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'List advances, deductions and bonuses' })
  async list(
    @Query(new ZodValidationPipe(wageAdjustmentsListQuerySchema))
    query: z.infer<typeof wageAdjustmentsListQuerySchema>,
  ): Promise<Omit<WageAdjustmentsListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<WageAdjustmentsListResponse>({
      queue: HR_ADJUSTMENTS_LIST_RPC,
      request: wageAdjustmentsListMessageSchema,
      payload: query,
      response: wageAdjustmentsListResponseSchema,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Record an adjustment',
    description:
      'An ADVANCE is paid when recorded and publishes hr.advance.paid.v1; a deduction or bonus is applied by the next payroll.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: WageAdjustmentSnapshot }> {
    const payload: WageAdjustmentCreateMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<WageAdjustmentCreateResponse>({
      queue: HR_ADJUSTMENTS_CREATE_RPC,
      request: wageAdjustmentCreateMessageSchema,
      payload,
      response: wageAdjustmentCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }

  @Post(':adjustmentId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Void an adjustment',
    description:
      'Refused once a payroll applied it (409 already_applied) or when it is already void.',
  })
  async void(
    @Param('adjustmentId', new ZodValidationPipe(adjustmentIdSchema))
    adjustmentId: string,
    @Body(new ZodValidationPipe(voidBodySchema))
    body: z.infer<typeof voidBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ adjustment: WageAdjustmentSnapshot }> {
    const payload: WageAdjustmentVoidMessage = {
      ...body,
      adjustmentId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<WageAdjustmentVoidResponse>({
      queue: HR_ADJUSTMENTS_VOID_RPC,
      request: wageAdjustmentVoidMessageSchema,
      payload,
      response: wageAdjustmentVoidResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { adjustment: response.adjustment };
  }
}
