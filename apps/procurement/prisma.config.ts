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
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
