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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  HR_ATTENDANCE_BULK_RPC,
  HR_ATTENDANCE_LIST_RPC,
  HR_ATTENDANCE_RECORD_RPC,
  attendanceBulkMessageSchema,
  attendanceBulkResponseSchema,
  attendanceListMessageSchema,
  attendanceListResponseSchema,
  attendanceRecordMessageSchema,
  attendanceRecordResponseSchema,
  attendanceStatusSchema,
  type AccessTokenClaims,
  type AttendanceBulkMessage,
  type AttendanceBulkResponse,
  type AttendanceRecordMessage,
  type AttendanceRecordResponse,
  type AttendanceSnapshot,
  type AttendanceListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';

/**
 * The attendance routes (M5.4): `/v1/attendance`.
 *
 * `POST /` records one worker's day; `POST /bulk` writes the supervisor's whole
 * sheet at once, all or nothing. A day already recorded is `409`, not an
 * overwrite (ADR-059). Reading is `hr:read`; recording is `hr:write`.
 */

export const attendanceListQuerySchema = z
  .object({
    workerId: z.uuid().optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    status: attendanceStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const recordBodySchema = attendanceRecordMessageSchema.omit({ actor: true });
const bulkBodySchema = attendanceBulkMessageSchema.omit({ actor: true });

@ApiTags('attendance')
@ApiBearerAuth('authAccessToken')
@Controller('attendance')
export class AttendanceController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('hr:read')
  @ApiOperation({ summary: 'List attendance, newest day first' })
  async list(
    @Query(new ZodValidationPipe(attendanceListQuerySchema))
    query: z.infer<typeof attendanceListQuerySchema>,
  ): Promise<Omit<AttendanceListResponse, 'ok'>> {
    return this.rpc.callWithoutOk<AttendanceListResponse>({
      queue: HR_ATTENDANCE_LIST_RPC,
      request: attendanceListMessageSchema,
      payload: query,
      response: attendanceListResponseSchema,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Record one worker-day',
    description: 'A second record for the same worker and day is 409.',
  })
  async record(
    @Body(new ZodValidationPipe(recordBodySchema))
    body: z.infer<typeof recordBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ record: AttendanceSnapshot }> {
    const payload: AttendanceRecordMessage = {
      ...body,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<AttendanceRecordResponse>({
      queue: HR_ATTENDANCE_RECORD_RPC,
      request: attendanceRecordMessageSchema,
      payload,
      response: attendanceRecordResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { record: response.record };
  }

  @Post('bulk')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('hr:write')
  @ApiOperation({
    summary: 'Record a whole day',
    description:
      'All or nothing: an unknown worker or an already-recorded row refuses the sheet, and nothing is written.',
  })
  async bulk(
    @Body(new ZodValidationPipe(bulkBodySchema))
    body: z.infer<typeof bulkBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ recorded: number }> {
    const payload: AttendanceBulkMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<AttendanceBulkResponse>({
      queue: HR_ATTENDANCE_BULK_RPC,
      request: attendanceBulkMessageSchema,
      payload,
      response: attendanceBulkResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { recorded: response.recorded };
  }
}
