// Bootstrap seed for the inventory service (docs/tasks/m2.md M2.1): the four
// measurement units everything else is based on — KG, TON, L, PCS.
//
// Plain ESM over the `pg` driver, the same shape as the auth seed (M1.1): the
// seed must run anywhere the service runs — dev shell, container entry, CI —
// without a TypeScript build or a TS runner, and the generated Prisma client
// is TypeScript a bare `node` cannot import (ADR-002).
//
// Idempotent by construction: `ON CONFLICT (code) DO NOTHING` leaves an
// existing row untouched, so running the seed twice does not rewrite names an
// operator may have edited and creates exactly four units.
//
// Usage (the repo loop injects DATABASE_URL from INVENTORY_DATABASE_URL):
//   npm run db:seed -- inventory

import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    'seed: DATABASE_URL is required — run via `npm run db:seed -- inventory`',
  );
  process.exit(1);
}

// `units.kind` is the UnitKind enum of docs/design/05-inventory.md. The names
// are the display names the UI shows (Arabic, with the English column filled
// for exports and the operator's own reference). They are written as Unicode
// escapes so every source file of this repository stays ASCII: the bytes are
// the same Arabic text, the file carries no non-Latin letters.
const UNITS = [
  { code: 'KG', name: '\u0643\u064a\u0644\u0648\u063a\u0631\u0627\u0645', nameEn: 'Kilogram', kind: 'WEIGHT' },
  { code: 'TON', name: '\u0637\u0646', nameEn: 'Ton', kind: 'WEIGHT' },
  { code: 'L', name: '\u0644\u062a\u0631', nameEn: 'Litre', kind: 'VOLUME' },
  { code: 'PCS', name: '\u0642\u0637\u0639\u0629', nameEn: 'Piece', kind: 'COUNT' },
];

const KINDS = new Set(['WEIGHT', 'VOLUME', 'COUNT', 'LENGTH']);
for (const unit of UNITS) {
  // Guard the seed against a typo that the database would reject late.
  if (!KINDS.has(unit.kind)) {
    console.error(`seed: unit ${unit.code} has an unknown kind ${unit.kind}`);
    process.exit(1);
  }
  if (unit.code.length > 10 || unit.name.length > 40) {
    console.error(`seed: unit ${unit.code} exceeds the column widths`);
    process.exit(1);
  }
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
try {
  let created = 0;
  for (const unit of UNITS) {
    const result = await pool.query(
      `INSERT INTO units (code, name, name_en, kind)
       VALUES ($1, $2, $3, $4::"UnitKind")
       ON CONFLICT (code) DO NOTHING
       RETURNING code`,
      [unit.code, unit.name, unit.nameEn, unit.kind],
    );
    created += result.rows.length;
  }

  const total = await pool.query('SELECT count(*)::int AS n FROM units');
  const existing = total.rows[0].n;
  if (created === 0) {
    console.log(`seed: units already present (${existing} rows) — left untouched`);
  } else {
    console.log(
      `seed: ${created} unit(s) created (${UNITS.map((u) => u.code).join(', ')}); ${existing} in total`,
    );
  }
} catch (error) {
  console.error(`seed: failed — ${error.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
