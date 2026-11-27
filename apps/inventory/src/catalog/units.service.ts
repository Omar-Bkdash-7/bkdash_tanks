import type { UnitsListResponse } from '@bkdash/contracts';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The measurement units the catalogue is seeded with (05-inventory.md). They
 * are read-only here: an item names one, and a go-live import checks its unit
 * column against this list before it writes anything.
 */
export class UnitsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<UnitsListResponse> {
    const rows = await this.prisma.unit.findMany({ orderBy: { code: 'asc' } });
    return {
      ok: true,
      units: rows.map((row) => ({
        code: row.code,
        name: row.name,
        nameEn: row.nameEn,
      })),
    };
  }
}
