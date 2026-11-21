// Prisma 7 CLI configuration for this app (the M0.6 pattern of record,
// ADR-002). The schema is a multi-file directory; migrations live beside it.
//
// `DATABASE_URL` is injected per-app by the repo scripts
// (scripts/prisma-loop.mjs maps `<SVC>_DATABASE_URL` → DATABASE_URL), so the
// file stays template-identical for every service. Ad-hoc CLI runs from this
// directory can export DATABASE_URL manually.

import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema',
  migrations: {
    path: 'prisma/migrations',
    // Bootstrap seed (M5.5): `npm run db:seed -- finance` runs `prisma db
    // seed`, which executes this command with the injected DATABASE_URL
    // inherited. It creates the expense categories and one default cashbox per
    // currency, and is idempotent.
    seed: 'node prisma/seed.mjs',
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
