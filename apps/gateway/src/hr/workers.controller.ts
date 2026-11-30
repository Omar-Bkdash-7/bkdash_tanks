import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  HR_WORKERS_CREATE_RPC,
  HR_WORKERS_GET_RPC,
  HR_WORKERS_LIST_RPC,
  HR_WORKERS_RATES_ADD_RPC,
  HR_WORKERS_RATES_LIST_RPC,
  HR_WORKERS_UPDATE_RPC,
  hrAmountSchema,
  hrCurrencySchema,
  payTypeSchema,
  workerCreateMessageSchema,
  workerCreateResponseSchema,
  workerGetMessageSchema,
  workerGetResponseSchema,
  workerRateAddMessageSchema,
  workerRateAddResponseSchema,
  workerRatesListMessageSchema,
  workerRatesListResponseSchema,
  workerStatusSchema,
  workerUpdateMessageSchema,
  workerUpdateResponseSchema,
  workersListMessageSchema,
  workersListResponseSchema,
  type AccessTokenClaims,
  type WorkerCreateMessage,
  type WorkerCreateResponse,
  type WorkerGetResponse,
  type WorkerRateAddMessage,
  type WorkerRateAddResponse,
  type WorkerRateSnapshot,
  type WorkerRatesListResponse,
  type WorkerSnapshot,
  type WorkerUpdateMessage,
  type WorkerUpdateResponse,
  type WorkersListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The worker routes (M5.4): `/v1/workers`, the master data and the pay history
 * of docs/design/09-hr.md.
 *
 * The bodies are the RPC messages minus the actor, which comes from the
 * verified JWT, so a route cannot be more permissive than the contract it
 * forwards to. Reading is `hr:read`; creating, editing and adding a rate are
 * `hr:write` — a rate change moves money, so it is not a read.
 */

const workerIdSchema = z.uuid();

export const workersListQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    status: workerStatusSchema.optional(),
    payType: payTypeSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = workerCreateMessageSchema.omit({ actor: true });
const updateBodySchema = workerUpdateMessageSchema.omit({
  actor: true,
  workerId: true,
});
const rateBodySchema = workerRateAddMessageSchema.omit({
  actor: true,
  workerId: true,
});

@ApiTags('workers')
@ApiBearerAuth('authAccessToken')
@Controller('workers')
export class WorkersController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'List workers' })
  async list(
    @Query(new ZodValidationPipe(workersListQuerySchema))
    query: z.infer<typeof workersListQuerySchema>,
  ): Promise<Omit<WorkersListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<WorkersListResponse>({
      queue: HR_WORKERS_LIST_RPC,
      request: workersListMessageSchema,
      payload: query,
      response: workersListResponseSchema,
    });
  }

  @Get(':workerId')
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'One worker' })
  async get(
    @Param('workerId', new ZodValidationPipe(workerIdSchema)) workerId: string,
  ): Promise<{ worker: WorkerSnapshot }> {
    const response = await this.rpc.call<WorkerGetResponse>({
      queue: HR_WORKERS_GET_RPC,
      request: workerGetMessageSchema,
      payload: { workerId },
      response: workerGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { worker: response.worker };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Create a worker',
    description: 'The pay type and currency are the hiring decision.',
  })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ worker: WorkerSnapshot }> {
    const payload: WorkerCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<WorkerCreateResponse>({
      queue: HR_WORKERS_CREATE_RPC,
      request: workerCreateMessageSchema,
      payload,
      response: workerCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { worker: response.worker };
  }

  @Patch(':workerId')
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Edit a worker',
    description:
      'Absent = unchanged, null clears. A pay change is written to the audit trail.',
  })
  async update(
    @Param('workerId', new ZodValidationPipe(workerIdSchema)) workerId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ worker: WorkerSnapshot }> {
    const payload: WorkerUpdateMessage = {
      ...body,
      workerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<WorkerUpdateResponse>({
      queue: HR_WORKERS_UPDATE_RPC,
      request: workerUpdateMessageSchema,
      payload,
      response: workerUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { worker: response.worker };
  }

  @Get(':workerId/rates')
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'The pay history of one worker, newest first' })
  async rates(
    @Param('workerId', new ZodValidationPipe(workerIdSchema)) workerId: string,
  ): Promise<{ rates: WorkerRateSnapshot[] }> {
    const response = await this.rpc.call<WorkerRatesListResponse>({
      queue: HR_WORKERS_RATES_LIST_RPC,
      request: workerRatesListMessageSchema,
      payload: { workerId },
      response: workerRatesListResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { rates: response.rates };
  }

  @Post(':workerId/rates')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Add a pay period',
    description:
      'Periods may not overlap (409 duplicate_period); the last period in force on a payroll date is the one paid.',
  })
  async addRate(
    @Param('workerId', new ZodValidationPipe(workerIdSchema)) workerId: string,
    @Body(new ZodValidationPipe(rateBodySchema))
    body: z.infer<typeof rateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ rate: WorkerRateSnapshot }> {
    const payload: WorkerRateAddMessage = {
      ...body,
      workerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<WorkerRateAddResponse>({
      queue: HR_WORKERS_RATES_ADD_RPC,
      request: workerRateAddMessageSchema,
      payload,
      response: workerRateAddResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { rate: response.rate };
  }
}

export { hrAmountSchema, hrCurrencySchema };
