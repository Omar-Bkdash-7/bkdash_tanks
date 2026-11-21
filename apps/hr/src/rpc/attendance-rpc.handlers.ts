import {
  parseAttendanceBulkMessage,
  parseAttendanceListMessage,
  parseAttendanceRecordMessage,
  type AttendanceBulkResponse,
  type AttendanceListResponse,
  type AttendanceRecordResponse,
} from '@bkdash/contracts';
import type { AttendanceService } from '../attendance/attendance.service.js';

/**
 * Parses one queue payload and delegates to the attendance service (the
 * workers handlers' convention). `async` on purpose: a `ZodError` from `parse`
 * becomes a rejection, which is the shape the RpcServer's try/catch expects.
 */
export class AttendanceRpcHandlers {
  constructor(private readonly attendance: AttendanceService) {}

  async handleRecord(raw: unknown): Promise<AttendanceRecordResponse> {
    return this.attendance.record(parseAttendanceRecordMessage(raw));
  }

  async handleBulk(raw: unknown): Promise<AttendanceBulkResponse> {
    return this.attendance.bulk(parseAttendanceBulkMessage(raw));
  }

  async handleList(raw: unknown): Promise<AttendanceListResponse> {
    return this.attendance.list(parseAttendanceListMessage(raw));
  }
}
