import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { AttendanceService } from '../src/attendance/attendance.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');

/**
 * M5.2 verification of docs/tasks/m5.md: a duplicate attendance record is
 * refused (single and bulk), a bulk entry writes the whole day or nothing, and
 * the list filters by worker and day.
 */
describe('attendance (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let attendance: AttendanceService;
  let postgres: StartedPostgres;
  const actorId = randomUUID();

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'hr'],
      {
        cwd: repoRoot,
        env: { ...process.env, HR_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    attendance = new AttendanceService(prisma);
  });

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  async function createWorker(code: string): Promise<string> {
    const worker = await prisma.worker.create({
      data: {
        code,
        fullName: `Worker ${code}`,
        payType: 'DAILY',
        payCurrency: 'SYP',
        createdBy: actorId,
      },
    });
    return worker.id;
  }

  it('records a day and refuses the same worker and day twice', async () => {
    const workerId = await createWorker('A-ONE');

    const first = await attendance.record({
      workerId,
      workDate: '2026-11-02',
      status: 'PRESENT',
      overtimeHours: '2.5',
      actor: { userId: actorId },
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.record).toMatchObject({
        workerId,
        workDate: '2026-11-02',
        status: 'PRESENT',
        overtimeHours: '2.5',
        recordedBy: actorId,
      });
    }

    const again = await attendance.record({
      workerId,
      workDate: '2026-11-02',
      status: 'ABSENT',
      actor: { userId: actorId },
    });
    expect(again).toEqual({ ok: false, reason: 'duplicate_record' });
    await expect(
      prisma.attendanceRecord.count({ where: { workerId } }),
    ).resolves.toBe(1);
  });

  it('refuses an unknown worker', async () => {
    const refused = await attendance.record({
      workerId: randomUUID(),
      workDate: '2026-11-03',
      status: 'PRESENT',
      actor: { userId: actorId },
    });
    expect(refused).toEqual({ ok: false, reason: 'unknown_worker' });
  });

  it('writes a whole day in one bulk call', async () => {
    const [one, two, three] = await Promise.all([
      createWorker('B-ONE'),
      createWorker('B-TWO'),
      createWorker('B-THREE'),
    ]);

    const written = await attendance.bulk({
      workDate: '2026-11-04',
      records: [
        { workerId: one, status: 'PRESENT' },
        { workerId: two, status: 'HALF_DAY', overtimeHours: '1' },
        { workerId: three, status: 'PAID_LEAVE' },
      ],
      actor: { userId: actorId },
    });
    expect(written).toEqual({ ok: true, recorded: 3 });

    const rows = await attendance.list({
      from: '2026-11-04',
      to: '2026-11-04',
      limit: 100,
      offset: 0,
    });
    expect(rows.total).toBe(3);
  });

  it('refuses the whole bulk sheet when one row already exists', async () => {
    const [known, fresh] = await Promise.all([
      createWorker('C-KNOWN'),
      createWorker('C-FRESH'),
    ]);
    await attendance.record({
      workerId: known,
      workDate: '2026-11-05',
      status: 'PRESENT',
      actor: { userId: actorId },
    });

    const refused = await attendance.bulk({
      workDate: '2026-11-05',
      records: [
        { workerId: fresh, status: 'PRESENT' },
        { workerId: known, status: 'PRESENT' },
      ],
      actor: { userId: actorId },
    });
    expect(refused).toEqual({ ok: false, reason: 'duplicate_record' });

    // All or nothing: the fresh worker's row was NOT written.
    await expect(
      prisma.attendanceRecord.count({ where: { workerId: fresh } }),
    ).resolves.toBe(0);
  });

  it('lists a worker day range, newest day first', async () => {
    const workerId = await createWorker('D-RANGE');
    for (const workDate of ['2026-11-01', '2026-11-02', '2026-11-03']) {
      await attendance.record({
        workerId,
        workDate,
        status: 'PRESENT',
        actor: { userId: actorId },
      });
    }

    const range = await attendance.list({
      workerId,
      from: '2026-11-02',
      to: '2026-11-03',
      limit: 100,
      offset: 0,
    });
    expect(range.total).toBe(2);
    expect(range.records.map((row) => row.workDate)).toEqual([
      '2026-11-03',
      '2026-11-02',
    ]);
  });
});
