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
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  PRODUCTION_BOMS_ACTIVATE_RPC,
  PRODUCTION_BOMS_CREATE_RPC,
  PRODUCTION_BOMS_GET_RPC,
  PRODUCTION_BOMS_LIST_RPC,
  PRODUCTION_BOMS_UPDATE_RPC,
  PRODUCTION_EQUIPMENT_CREATE_RPC,
  PRODUCTION_EQUIPMENT_GET_RPC,
  PRODUCTION_EQUIPMENT_LIST_RPC,
  PRODUCTION_EQUIPMENT_UPDATE_RPC,
  PRODUCTION_FUEL_CREATE_RPC,
  PRODUCTION_FUEL_GET_RPC,
  PRODUCTION_FUEL_LIST_RPC,
  PRODUCTION_FUEL_VOID_RPC,
  PRODUCTION_RUNS_CANCEL_RPC,
  PRODUCTION_RUNS_COMPLETE_RPC,
  PRODUCTION_RUNS_CREATE_RPC,
  PRODUCTION_RUNS_GET_RPC,
  PRODUCTION_RUNS_LIST_RPC,
  PRODUCTION_RUNS_RESEND_RPC,
  PRODUCTION_RUNS_REVERSE_RPC,
  PRODUCTION_RUNS_START_RPC,
  PRODUCTION_RUNS_UPDATE_RPC,
  bomCreateMessageSchema,
  bomSnapshotSchema,
  bomUpdateMessageSchema,
  bomActivateMessageSchema,
  bomGetMessageSchema,
  bomsListMessageSchema,
  bomsListResponseSchema,
  equipmentCreateMessageSchema,
  equipmentGetMessageSchema,
  equipmentListMessageSchema,
  equipmentListResponseSchema,
  equipmentSnapshotSchema,
  equipmentUpdateMessageSchema,
  fuelCreateMessageSchema,
  fuelGetMessageSchema,
  fuelLogSnapshotSchema,
  fuelLogsListMessageSchema,
  fuelLogsListResponseSchema,
  fuelVoidMessageSchema,
  runCancelMessageSchema,
  runCompleteMessageSchema,
  runCreateMessageSchema,
  runGetMessageSchema,
  runResendMessageSchema,
  runReverseMessageSchema,
  runSnapshotSchema,
  runStartMessageSchema,
  runUpdateMessageSchema,
  runsListMessageSchema,
  runsListResponseSchema,
  type AccessTokenClaims,
  type BomsListMessage,
  type BomsListResponse,
  type EquipmentListMessage,
  type EquipmentListResponse,
  type FuelLogsListMessage,
  type FuelLogsListResponse,
  type RunsListMessage,
  type RunsListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The production surface of the gateway (M3.7, 07-production.md):
 * `/v1/equipment`, `/v1/boms`, `/v1/production-runs` and `/v1/fuel-usage`.
 * Every route is a thin translation of HTTP onto one contract message — the
 * services own the rules, the gateway owns the token's `production:read` /
 * `production:write` and the actor on the audit columns.
 *
 * The four controllers live in one file because they share that rule and
 * differ only in their resource; the reports have their own file.
 */

const idParam = z.uuid();
const bool = z.enum(['true', 'false']).transform((value) => value === 'true');
const listQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
};

const equipmentListQuery = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    type: z.enum(['MACHINE', 'GENERATOR', 'MOLD', 'VEHICLE', 'OTHER']).optional(),
    status: z.enum(['ACTIVE', 'MAINTENANCE', 'RETIRED']).optional(),
    includeRetired: bool.optional(),
    ...listQuery,
  })
  .strict();

const bomListQuery = z
  .object({
    itemId: z.uuid().optional(),
    status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
    ...listQuery,
  })
  .strict();

const runsListQuery = z
  .object({
    status: z
      .enum(['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'REVERSED'])
      .optional(),
    inventoryStatus: z
      .enum(['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED'])
      .optional(),
    equipmentId: z.uuid().optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    ...listQuery,
  })
  .strict();

const fuelListQuery = z
  .object({
    equipmentId: z.uuid().optional(),
    runId: z.uuid().optional(),
    status: z.enum(['CONFIRMED', 'VOIDED']).optional(),
    inventoryStatus: z
      .enum(['NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED'])
      .optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    ...listQuery,
  })
  .strict();

/** `actor` is the gateway's, never the body's (the M2.11 convention). */
const equipmentCreateBody = equipmentCreateMessageSchema.omit({ actor: true });
const equipmentUpdateBody = equipmentUpdateMessageSchema.omit({
  actor: true,
  equipmentId: true,
});
const bomCreateBody = bomCreateMessageSchema.omit({ actor: true });
const bomUpdateBody = bomUpdateMessageSchema.omit({ actor: true, bomId: true });
const runCreateBody = runCreateMessageSchema.omit({ actor: true });
const runUpdateBody = runUpdateMessageSchema.omit({ actor: true, runId: true });
const runCancelBody = runCancelMessageSchema.omit({ actor: true, runId: true });
const runReverseBody = runReverseMessageSchema.omit({ actor: true, runId: true });
const runCompleteBody = runCompleteMessageSchema.omit({ actor: true, runId: true });
const fuelCreateBody = fuelCreateMessageSchema.omit({ actor: true });
const fuelVoidBody = fuelVoidMessageSchema.omit({ actor: true, usageId: true });

@ApiTags('production')
@ApiBearerAuth()
@Controller('v1/equipment')
export class EquipmentController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List equipment' })
  async list(
    @Query(new ZodValidationPipe(equipmentListQuery))
    query: z.infer<typeof equipmentListQuery>,
  ) {
    const message: EquipmentListMessage = {
      ...query,
      includeRetired: query.includeRetired ?? false,
    };
    const response = await this.rpc.call<EquipmentListResponse>({
      queue: PRODUCTION_EQUIPMENT_LIST_RPC,
      request: equipmentListMessageSchema,
      payload: message,
      response: equipmentListResponseSchema,
    });
    return {
      equipment: response.equipment,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Create equipment' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(equipmentCreateBody))
    body: z.infer<typeof equipmentCreateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      equipment?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_EQUIPMENT_CREATE_RPC,
      request: equipmentCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'invalid');
    return { equipment: response.equipment };
  }

  @Get(':equipmentId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One equipment' })
  async get(
    @Param('equipmentId', new ZodValidationPipe(idParam)) equipmentId: string,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      equipment?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_EQUIPMENT_GET_RPC,
      request: equipmentGetMessageSchema,
      payload: { equipmentId },
      response: z.union([
        z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { equipment: response.equipment };
  }

  @Patch(':equipmentId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Update equipment (absent = unchanged)' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('equipmentId', new ZodValidationPipe(idParam)) equipmentId: string,
    @Body(new ZodValidationPipe(equipmentUpdateBody))
    body: z.infer<typeof equipmentUpdateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      equipment?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_EQUIPMENT_UPDATE_RPC,
      request: equipmentUpdateMessageSchema,
      payload: { ...body, equipmentId, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), equipment: equipmentSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { equipment: response.equipment };
  }
}

@ApiTags('production')
@ApiBearerAuth()
@Controller('v1/boms')
export class BomsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List recipes' })
  async list(
    @Query(new ZodValidationPipe(bomListQuery))
    query: z.infer<typeof bomListQuery>,
  ) {
    const message: BomsListMessage = { ...query };
    const response = await this.rpc.call<BomsListResponse>({
      queue: PRODUCTION_BOMS_LIST_RPC,
      request: bomsListMessageSchema,
      payload: message,
      response: bomsListResponseSchema,
    });
    return {
      boms: response.boms,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Create a DRAFT recipe' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(bomCreateBody))
    body: z.infer<typeof bomCreateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_CREATE_RPC,
      request: bomCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'invalid');
    return { bom: response.bom };
  }

  @Get(':bomId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One recipe with its lines' })
  async get(@Param('bomId', new ZodValidationPipe(idParam)) bomId: string) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_GET_RPC,
      request: bomGetMessageSchema,
      payload: { bomId },
      response: z.union([
        z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }

  @Patch(':bomId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Edit a DRAFT recipe' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('bomId', new ZodValidationPipe(idParam)) bomId: string,
    @Body(new ZodValidationPipe(bomUpdateBody))
    body: z.infer<typeof bomUpdateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_UPDATE_RPC,
      request: bomUpdateMessageSchema,
      payload: { ...body, bomId, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }

  @Post(':bomId/activate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Activate a recipe (archives the previous version)' })
  async activate(
    @CurrentUser() user: AccessTokenClaims,
    @Param('bomId', new ZodValidationPipe(idParam)) bomId: string,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      bom?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_BOMS_ACTIVATE_RPC,
      request: bomActivateMessageSchema,
      payload: { bomId, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), bom: bomSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { bom: response.bom };
  }
}

@ApiTags('production')
@ApiBearerAuth()
@Controller('v1/production-runs')
export class ProductionRunsController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  private async run(
    queue: string,
    request: z.ZodType,
    payload: unknown,
  ): Promise<unknown> {
    const response = await this.rpc.call<{
      ok: boolean;
      run?: unknown;
      reason?: string;
    }>({
      queue,
      request,
      payload,
      response: z.union([
        z.object({ ok: z.literal(true), run: runSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return response.run;
  }

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List runs' })
  async list(
    @Query(new ZodValidationPipe(runsListQuery))
    query: z.infer<typeof runsListQuery>,
  ) {
    const response = await this.rpc.call<RunsListResponse>({
      queue: PRODUCTION_RUNS_LIST_RPC,
      request: runsListMessageSchema,
      payload: query satisfies RunsListMessage,
      response: runsListResponseSchema,
    });
    return {
      runs: response.runs,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Plan a run from its outputs\' recipes' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(runCreateBody))
    body: z.infer<typeof runCreateBody>,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_CREATE_RPC, runCreateMessageSchema, {
        ...body,
        actor: actorOf(user),
      }),
    };
  }

  @Get(':runId')
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'One run with materials and outputs' })
  async get(@Param('runId', new ZodValidationPipe(idParam)) runId: string) {
    return {
      run: await this.run(PRODUCTION_RUNS_GET_RPC, runGetMessageSchema, { runId }),
    };
  }

  @Patch(':runId')
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Edit a PLANNED or IN_PROGRESS run' })
  async update(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runUpdateBody))
    body: z.infer<typeof runUpdateBody>,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_UPDATE_RPC, runUpdateMessageSchema, {
        ...body,
        runId,
        actor: actorOf(user),
      }),
    };
  }

  @Post(':runId/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  async start(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_START_RPC, runStartMessageSchema, {
        runId,
        actor: actorOf(user),
      }),
    };
  }

  @Post(':runId/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Complete a run (consumes the materials in inventory)' })
  async complete(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runCompleteBody))
    body: z.infer<typeof runCompleteBody>,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_COMPLETE_RPC, runCompleteMessageSchema, {
        ...body,
        runId,
        actor: actorOf(user),
      }),
    };
  }

  @Post(':runId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  async cancel(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runCancelBody))
    body: z.infer<typeof runCancelBody>,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_CANCEL_RPC, runCancelMessageSchema, {
        ...body,
        runId,
        actor: actorOf(user),
      }),
    };
  }

  @Post(':runId/resend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Re-send a rejected run to inventory' })
  async resend(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_RESEND_RPC, runResendMessageSchema, {
        runId,
        actor: actorOf(user),
      }),
    };
  }

  @Post(':runId/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Reverse a completed run' })
  async reverse(
    @CurrentUser() user: AccessTokenClaims,
    @Param('runId', new ZodValidationPipe(idParam)) runId: string,
    @Body(new ZodValidationPipe(runReverseBody))
    body: z.infer<typeof runReverseBody>,
  ) {
    return {
      run: await this.run(PRODUCTION_RUNS_REVERSE_RPC, runReverseMessageSchema, {
        ...body,
        runId,
        actor: actorOf(user),
      }),
    };
  }
}

@ApiTags('production')
@ApiBearerAuth()
@Controller('v1/fuel-usage')
export class FuelUsageController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('production:read')
  @ApiOperation({ summary: 'List fuel logs' })
  async list(
    @Query(new ZodValidationPipe(fuelListQuery))
    query: z.infer<typeof fuelListQuery>,
  ) {
    const response = await this.rpc.call<FuelLogsListResponse>({
      queue: PRODUCTION_FUEL_LIST_RPC,
      request: fuelLogsListMessageSchema,
      payload: query satisfies FuelLogsListMessage,
      response: fuelLogsListResponseSchema,
    });
    return {
      logs: response.logs,
      total: response.total,
      limit: response.limit,
      offset: response.offset,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Log fuel for an equipment' })
  async create(
    @CurrentUser() user: AccessTokenClaims,
    @Body(new ZodValidationPipe(fuelCreateBody))
    body: z.infer<typeof fuelCreateBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      log?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_FUEL_CREATE_RPC,
      request: fuelCreateMessageSchema,
      payload: { ...body, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'invalid');
    return { log: response.log };
  }

  @Get(':usageId')
  @RequirePermissions('production:read')
  async get(@Param('usageId', new ZodValidationPipe(idParam)) usageId: string) {
    const response = await this.rpc.call<{
      ok: boolean;
      log?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_FUEL_GET_RPC,
      request: fuelGetMessageSchema,
      payload: { usageId },
      response: z.union([
        z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { log: response.log };
  }

  @Post(':usageId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('production:write')
  @ApiOperation({ summary: 'Void a fuel log (inventory reverses the consumption)' })
  async void(
    @CurrentUser() user: AccessTokenClaims,
    @Param('usageId', new ZodValidationPipe(idParam)) usageId: string,
    @Body(new ZodValidationPipe(fuelVoidBody))
    body: z.infer<typeof fuelVoidBody>,
  ) {
    const response = await this.rpc.call<{
      ok: boolean;
      log?: unknown;
      reason?: string;
    }>({
      queue: PRODUCTION_FUEL_VOID_RPC,
      request: fuelVoidMessageSchema,
      payload: { ...body, usageId, actor: actorOf(user) },
      response: z.union([
        z.object({ ok: z.literal(true), log: fuelLogSnapshotSchema }).strict(),
        z.object({ ok: z.literal(false), reason: z.string() }).strict(),
      ]),
    });
    if (!response.ok) throwRefusal(response.reason ?? 'not_found');
    return { log: response.log };
  }
}
