// Bootstrap seed for the sales service (docs/tasks/m4.md M4.1): the price
// lists every price is resolved from (08-sales.md) and the WALKIN customer
// that direct cash sales are typed against.
//
// Plain ESM over the `pg` driver, the same shape as the inventory seed (M2.1):
// the seed must run anywhere the service runs — dev shell, container entry,
// CI — without a TypeScript build or a TS runner, and the generated Prisma
// client is TypeScript a bare `node` cannot import (ADR-002).
//
// Idempotent by construction: `ON CONFLICT (code) DO NOTHING` leaves existing
// rows untouched, so running the seed twice does not rewrite a name or a price
// list an operator may have edited, and creates exactly two lists and one
// customer.
//
// Usage (the repo loop injects DATABASE_URL from SALES_DATABASE_URL):
//   npm run db:seed -- sales

import { randomUUID } from 'node:crypto';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    'seed: DATABASE_URL is required — run via `npm run db:seed -- sales`',
  );
  process.exit(1);
}

// Retail is the default: a customer without a price list falls back to it, and
// the seeded WALKIN customer is priced from it.
const PRICE_LISTS = [
  { code: 'RETAIL', name: 'Retail', isDefault: true },
  { code: 'WHOLESALE', name: 'Wholesale', isDefault: false },
];

// creditLimitBase 0 = cash only (08-sales.md rule 1), which is what a walk-in
// sale is.
const WALKIN = {
  code: 'WALKIN',
  name: 'Walk-in customer',
  type: 'WALK_IN',
  status: 'ACTIVE',
  priceListCode: 'RETAIL',
};

const CUSTOMER_TYPES = new Set(['WHOLESALE', 'RETAIL', 'WALK_IN']);
const CUSTOMER_STATUSES = new Set([
  'PENDING_APPROVAL',
  'ACTIVE',
  'BLOCKED',
  'MERGED',
]);

// Guard the seed against a typo that the database would reject late (the same
// pattern as the inventory seed).
for (const list of PRICE_LISTS) {
  if (list.code.length > 20 || list.name.length > 80) {
    console.error(`seed: price list ${list.code} exceeds the column widths`);
    process.exit(1);
  }
}
if (!CUSTOMER_TYPES.has(WALKIN.type) || !CUSTOMER_STATUSES.has(WALKIN.status)) {
  console.error(`seed: WALKIN has an unknown type or status`);
  process.exit(1);
}
if (WALKIN.code.length > 20 || WALKIN.name.length > 160) {
  console.error('seed: WALKIN exceeds the column widths');
  process.exit(1);
}

// RFC 9562 UUIDv7 — time-ordered, matching the `@default(uuid(7))` convention
// that Prisma applies on the client side; the database itself has no default
// on `id` and `updated_at`, so a raw INSERT supplies both (the auth seed's
// helper, repeated here because a seed has no shared module to import).
//
// `crypto.randomUUID()` is the CSPRNG source here on purpose: it is 122 random
// bits from the same OpenSSL generator, and Node ships no v7, so the layout is
// rebuilt from its bytes — 48-bit timestamp, version 7, 12 rand_a bits, `10`
// variant, 62 rand_b bits (all 74 of the RFC's optional bits stay random; no
// counter, so ordering is by millisecond only, which is what the seed needs).
// The offsets matter: index 12 of a v4 UUID is its constant version nibble and
// must not be copied into rand_a, and index 16 is its variant nibble.
function uuidV7() {
  const hex = randomUUID().replaceAll('-', '');
  const timestamp = Date.now().toString(16).padStart(12, '0').slice(-12);
  return (
    `${timestamp.slice(0, 8)}-${timestamp.slice(8, 12)}` +
    `-7${hex.slice(13, 16)}` +
    `-${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}` +
    `-${hex.slice(20, 32)}`
  );
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
try {
  let listsCreated = 0;
  for (const list of PRICE_LISTS) {
    // The default flag only lands on a table that has none yet, so a database
    // where an operator already named another default keeps that choice and
    // the partial unique index is never the way the seed fails.
    const result = await pool.query(
      `INSERT INTO price_lists (id, code, name, is_default, updated_at)
       VALUES ($1, $2, $3, $4::boolean AND NOT EXISTS (SELECT 1 FROM price_lists WHERE is_default), now())
       ON CONFLICT (code) DO NOTHING
       RETURNING code`,
      [uuidV7(), list.code, list.name, list.isDefault],
    );
    listsCreated += result.rows.length;
  }

  const retail = await pool.query('SELECT id FROM price_lists WHERE code = $1', [
    WALKIN.priceListCode,
  ]);
  if (retail.rows.length === 0) {
    console.error(
      `seed: price list ${WALKIN.priceListCode} is missing after the insert`,
    );
    process.exit(1);
  }

  const customer = await pool.query(
    `INSERT INTO customers (id, code, type, status, name, price_list_id, credit_limit_base, updated_at)
     VALUES ($1, $2, $3::"CustomerType", $4::"CustomerStatus", $5, $6, 0, now())
     ON CONFLICT (code) DO NOTHING
     RETURNING code`,
    [
      uuidV7(),
      WALKIN.code,
      WALKIN.type,
      WALKIN.status,
      WALKIN.name,
      retail.rows[0].id,
    ],
  );

  const lists = await pool.query('SELECT count(*)::int AS n FROM price_lists');
  const defaults = await pool.query(
    'SELECT count(*)::int AS n FROM price_lists WHERE is_default',
  );
  const customers = await pool.query('SELECT count(*)::int AS n FROM customers');
  console.log(
    `seed: ${listsCreated} price list(s) created ` +
      `(${PRICE_LISTS.map((l) => l.code).join(', ')}); ` +
      `${lists.rows[0].n} in total, ${defaults.rows[0].n} default`,
  );
  console.log(
    customer.rows.length === 0
      ? `seed: customer ${WALKIN.code} already present — left untouched`
      : `seed: customer ${WALKIN.code} created (${customers.rows[0].n} in total)`,
  );
} catch (error) {
  console.error(`seed: failed — ${error.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
