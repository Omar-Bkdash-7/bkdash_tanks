import type {
  EquipmentCreateMessage,
  EquipmentCreateResponse,
  EquipmentGetMessage,
  EquipmentGetResponse,
  EquipmentListMessage,
  EquipmentListResponse,
  EquipmentSnapshot,
  EquipmentUpdateMessage,
  EquipmentUpdateResponse,
} from '@bkdash/contracts';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Equipment of docs/design/07-production.md: master data that is retired,
 * never deleted (02-conventions.md "Deletion"). Codes are unique; everything
 * else is editable while the machine lives.
 *
 * No event is published here: 12-events.md has no equipment event — runs and
 * fuel logs are what inventory cares about (M3.3, M3.6).
 *
 * Authorization is the gateway's (`production:write`/`production:read`, M3.7);
 * the actor is recorded on the audit columns.
 */

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

type EquipmentRow = Prisma.EquipmentGetPayload<Record<string, never>>;

function toSnapshot(row: EquipmentRow): EquipmentSnapshot {
  return {
    equipmentId: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    status: row.status,
    defaultFuelItemId: row.defaultFuelItemId,
    notes: row.notes,
  };
}

export class EquipmentService {
  private readonly prisma: PrismaService;

  constructor(options: { prisma: PrismaService }) {
    this.prisma = options.prisma;
  }

  async create(
    message: EquipmentCreateMessage,
  ): Promise<EquipmentCreateResponse> {
    try {
      const equipment = await this.prisma.equipment.create({
        data: {
          code: message.code,
          name: message.name,
          type: message.type,
          ...(message.status === undefined ? {} : { status: message.status }),
          ...(message.defaultFuelItemId === undefined
            ? {}
            : { defaultFuelItemId: message.defaultFuelItemId }),
          ...(message.notes === undefined ? {} : { notes: message.notes }),
          createdBy: message.actor.userId,
        },
      });
      return { ok: true, equipment: toSnapshot(equipment) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async update(
    message: EquipmentUpdateMessage,
  ): Promise<EquipmentUpdateResponse> {
    const existing = await this.prisma.equipment.findUnique({
      where: { id: message.equipmentId },
      select: { id: true },
    });
    if (existing === null) {
      return { ok: false, reason: 'not_found' };
    }

    // Absent = unchanged, explicit null = cleared (the item-update convention).
    const data: Prisma.EquipmentUpdateInput = { updatedBy: message.actor.userId };
    for (const field of [
      'code',
      'name',
      'type',
      'status',
      'defaultFuelItemId',
      'notes',
    ] as const) {
      const value = message[field];
      if (value !== undefined) {
        (data as Record<string, unknown>)[field] = value;
      }
    }

    try {
      const equipment = await this.prisma.equipment.update({
        where: { id: message.equipmentId },
        data,
      });
      return { ok: true, equipment: toSnapshot(equipment) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: false, reason: 'duplicate_code' };
      }
      throw error;
    }
  }

  async get(message: EquipmentGetMessage): Promise<EquipmentGetResponse> {
    const equipment = await this.prisma.equipment.findUnique({
      where: { id: message.equipmentId },
    });
    if (equipment === null) {
      return { ok: false, reason: 'not_found' };
    }
    return { ok: true, equipment: toSnapshot(equipment) };
  }

  async list(message: EquipmentListMessage): Promise<EquipmentListResponse> {
    const where: Prisma.EquipmentWhereInput = {};
    if (message.type !== undefined) {
      where.type = message.type;
    }
    if (message.status !== undefined) {
      where.status = message.status;
    } else if (!message.includeRetired) {
      where.status = { not: 'RETIRED' };
    }
    if (message.search !== undefined) {
      where.OR = [
        { code: { contains: message.search, mode: 'insensitive' } },
        { name: { contains: message.search, mode: 'insensitive' } },
      ];
    }

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.equipment.count({ where }),
      this.prisma.equipment.findMany({
        where,
        orderBy: { code: 'asc' },
        skip: message.offset,
        take: message.limit,
      }),
    ]);

    return {
      ok: true,
      equipment: rows.map(toSnapshot),
      total,
      limit: message.limit,
      offset: message.offset,
    };
  }
}
