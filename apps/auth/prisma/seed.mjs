// Bootstrap seed for the auth service (docs/tasks/m1.md M1.1): creates the
// first ADMIN from BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PHONE.
//
// Plain ESM over the `pg` driver (already a production dependency) instead of
// the generated Prisma client: the seed must run anywhere the service runs —
// dev shell, container entry, CI — without a TypeScript build or an extra
// TS-runner dependency, and the generated client is TypeScript that a bare
// `node` cannot import (ADR-002's emitted `.js` specifiers). The SQL mirrors
// the one migration that creates these tables.
//
// Idempotent by construction: an existing bootstrap email is left untouched
// (`ON CONFLICT (email) DO NOTHING`), so running the seed twice creates
// exactly one user, and re-runs never resurrect a demoted or suspended admin.
// A phone collision with a DIFFERENT user is a configuration error and fails
// loudly instead of being swallowed.
//
// Usage (the repo loop injects DATABASE_URL from AUTH_DATABASE_URL):
//   npm run db:seed -- auth
//
// Environment:
//   BOOTSTRAP_ADMIN_EMAIL  required — stored lowercase and trimmed
//   BOOTSTRAP_ADMIN_PHONE  required — E.164
//   BOOTSTRAP_ADMIN_NAME   optional — fullName, default "Bootstrap Admin"

import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    'seed: DATABASE_URL is required — run via `npm run db:seed -- auth`',
  );
  process.exit(1);
}

const email = (process.env.BOOTSTRAP_ADMIN_EMAIL ?? '').trim().toLowerCase();
const phone = (process.env.BOOTSTRAP_ADMIN_PHONE ?? '').trim();
const fullName = (process.env.BOOTSTRAP_ADMIN_NAME ?? 'Bootstrap Admin').trim();

if (!email.includes('@') || email.length > 254) {
  console.error(
    'seed: BOOTSTRAP_ADMIN_EMAIL must be a valid email address (<= 254 chars)',
  );
  process.exit(1);
}
// E.164: "+" then 1–15 digits, first digit 1–9 (ITU-T E.164).
if (!/^\+[1-9]\d{1,14}$/.test(phone)) {
  console.error(
    'seed: BOOTSTRAP_ADMIN_PHONE must be E.164 (e.g. +9647701234567)',
  );
  process.exit(1);
}
if (!fullName || fullName.length > 120) {
  console.error('seed: BOOTSTRAP_ADMIN_NAME must be 1–120 characters');
  process.exit(1);
}

// RFC 9562 UUIDv7 — time-ordered, matching the `@default(uuid(7))` convention
// (docs/.kiro/steering/prisma.md) that Prisma applies on the client side.
// Layout in hex: 12 unix_ts_ms + 1 version(7) + 3 rand_a + 1 variant(10x)
// + 15 rand_b = 32.
function uuidV7() {
  const timestamp = Date.now();
  const bytes = randomUUID().replaceAll('-', '');
  return (
    timestamp.toString(16).padStart(12, '0').slice(-12) +
    '7' +
    bytes.slice(12, 15) +
    ((parseInt(bytes[15], 16) & 0x3) | 0x8).toString(16) +
    bytes.slice(17, 32)
  );
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
try {
  await pool.query('BEGIN');
  const inserted = await pool.query(
    `INSERT INTO users
       (id, email, phone, full_name, role, status, updated_at)
     VALUES ($1, $2, $3, $4, 'ADMIN', 'ACTIVE', now())
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [uuidV7(), email, phone, fullName],
  );

  if (inserted.rows.length === 1) {
    await pool.query('COMMIT');
    console.log(`seed: bootstrap ADMIN created (${email})`);
  } else {
    await pool.query('ROLLBACK');
    const existing = await pool.query(
      'SELECT role::text, status::text FROM users WHERE email = $1',
      [email],
    );
    if (existing.rows.length === 0) {
      // Unreachable with the upsert above unless the row vanished mid-run.
      console.error('seed: bootstrap admin row disappeared — re-run the seed');
      process.exit(1);
    }
    console.log(
      `seed: bootstrap admin already exists (${email}, ` +
        `role=${existing.rows[0].role}, status=${existing.rows[0].status}) — left untouched`,
    );
  }
} catch (error) {
  await pool.query('ROLLBACK').catch(() => {});
  console.error(`seed: failed — ${error.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
